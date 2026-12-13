import {context, ROOT_CONTEXT, type Context, SpanKind, SpanStatusCode, trace, type Span} from '@opentelemetry/api';
import {OTLPTraceExporter} from '@opentelemetry/exporter-trace-otlp-http';
import {NodeSDK} from '@opentelemetry/sdk-node';
import type {RequestHandler} from 'express';
import type {LogMessage} from '../logs/messaging';

const serviceName = 'log-ingestion-service';

export function startTracing(endpoint?: string) {
    if (!endpoint) {
        console.warn('OTEL_EXPORTER_OTLP_ENDPOINT is unset. Trace export is disabled.');
    }

    // The SDK reads the OTLP headers and appends /v1/traces to the base endpoint.
    const sdk = new NodeSDK({
        serviceName,
        ...(endpoint ? {traceExporter: new OTLPTraceExporter()} : {spanProcessors: []}),
        metricReaders: [],
        logRecordProcessors: [],
    });
    sdk.start();
    return sdk;
}

function completion<T>(span: Span, update: (outcome: T) => void) {
    let ended = false;
    return (outcome: T) => {
        if (ended) return;
        ended = true;
        try {
            update(outcome);
        } finally {
            span.end();
        }
    };
}

type IngestionOutcome = {
    status?: number;
    counts?: { accepted: number; rejected: number };
};

export function traceIngestion(method: string, route: string) {
    const span = trace.getTracer(serviceName).startSpan(`${method} ${route}`, {
        kind: SpanKind.SERVER,
        attributes: {'http.request.method': method, 'http.route': route},
    }, ROOT_CONTEXT);

    const finish = completion<IngestionOutcome>(span, ({status, counts}) => {
        if (status !== undefined) {
            span.setAttribute('http.response.status_code', status);
            if (status >= 500) span.setStatus({code: SpanStatusCode.ERROR});
        }
        if (counts) {
            span.setAttributes({
                'logs.accepted_count': counts.accepted,
                'logs.rejected_count': counts.rejected,
            });
        }
    });
    return Object.assign(finish, {context: trace.setSpanContext(ROOT_CONTEXT, span.spanContext())});
}

export const traceIngestionRequest: RequestHandler = (req, res, next) => {
    const finish = traceIngestion(req.method, req.route.path);
    res.locals.ingestionContext = finish.context;
    res.once('close', () => finish({
        status: res.headersSent ? res.statusCode : undefined,
        counts: res.locals.ingestionCounts,
    }));
    next();
};

type Outcome = { success: true } | { success: false; error: Error };

export function traceProcessing({entry, parent}: LogMessage, depth: number) {
    const span = trace.getTracer(serviceName).startSpan('process log entry', {
        attributes: {
            'log.level': entry.level,
            'log.service': entry.meta?.service,
            'queue.depth': depth,
        },
    }, parent);

    const finish = completion<Outcome & { retries: number }>(span, outcome => {
        span.setAttribute('worker.retry_count', outcome.retries);
        if (!outcome.success) span.setStatus({code: SpanStatusCode.ERROR});
    });
    return Object.assign(finish, {context: trace.setSpan(ROOT_CONTEXT, span)});
}

export function traceProcessingAttempt(parent: Context, attempt: number) {
    const processing = trace.getSpan(parent);
    processing?.setAttribute('worker.retry_count', attempt - 1);
    const span = trace.getTracer(serviceName).startSpan('process log entry attempt', {
        attributes: {'worker.attempt': attempt},
    }, parent);

    const finish = completion<Outcome>(span, outcome => {
        if (outcome.success) return;
        processing?.recordException(outcome.error);
        span.recordException(outcome.error);
        span.setStatus({code: SpanStatusCode.ERROR});
    });
    return Object.assign(finish, {
        run: (process: () => Promise<void>) => context.with(trace.setSpan(parent, span), process),
    });
}
