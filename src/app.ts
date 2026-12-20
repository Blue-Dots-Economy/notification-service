import Fastify from 'fastify';
import { adminTemplateRoutes } from './routes/admin-templates';
import { adminPolicyRoutes } from './routes/admin-policies';
import { adminExportRoutes } from './routes/admin-export';
import { docsRoutes } from './routes/docs';
import { healthRoutes } from './routes/health';
import { metricsRoutes } from './routes/metrics';
import { notifyRoutes } from './routes/notify';
import { v1NotifyRoutes } from './routes/v1-notify';
import { providerRoutes } from './routes/providers';
import { retryRoutes } from './routes/retry';
import { registerRawJsonBody } from './plugins/raw-body';
import { registerApiStandard, serverOptions } from './lib/http/standard';

// The raised body limit for attachments is set on /notify and /v1/notify
// themselves; every other route keeps Fastify's 1 MB default.
const app = Fastify(serverOptions());

// Before any route: HMAC v2 signs the exact JSON body bytes.
registerRawJsonBody(app);
// Request id, trace id, and problem+json for errors no route answered itself.
registerApiStandard(app);

app.register(healthRoutes());
app.register(docsRoutes);
app.register(adminTemplateRoutes);
app.register(adminPolicyRoutes);
app.register(adminExportRoutes);
app.register(notifyRoutes);
app.register(v1NotifyRoutes);
app.register(providerRoutes);
app.register(metricsRoutes);
app.register(retryRoutes);

export default app;
