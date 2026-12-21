import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { providers } from '../lib/providers';
import { serializeProvider } from '../lib/utils/provider-docs';
import { authenticate } from '../plugins/auth';
import { sendProblem, sendValidationProblem } from '../lib/http/problem';

const ProviderParamsSchema = z.object({
  name: z.string(),
});

export async function providerRoutes(app: FastifyInstance) {
  app.get('/providers', { preHandler: authenticate({ scope: 'any' }) }, async () => {
    return Object.values(providers).map(serializeProvider);
  });

  app.get('/providers/:name', { preHandler: authenticate({ scope: 'any' }) }, async (req, reply) => {
    const parsed = ProviderParamsSchema.safeParse(req.params);
    if (!parsed.success) return sendValidationProblem(reply, parsed.error);

    const provider = providers[parsed.data.name];
    if (!provider) return sendProblem(reply, 404, { error: 'Provider not found' });

    return serializeProvider(provider);
  });
}
