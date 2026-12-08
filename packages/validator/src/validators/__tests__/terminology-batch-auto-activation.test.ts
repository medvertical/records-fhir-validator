import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { TerminologyApiClient } from '../terminology-api-client.js';
import { setTerminologyHttpTransport } from '../terminology-http-transport.js';
import { TerminologyRequestBroker } from '../terminology-request-broker.js';
import {
  clearTerminologyServerCapabilitiesCache,
  isTerminologyServerBatchSupported,
} from '../terminology-server-capabilities-probe.js';

describe('TerminologyBatchCoalescer auto-activation in default library mode', () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    setTerminologyHttpTransport(null);
    clearTerminologyServerCapabilitiesCache();
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
      server = null;
    }
  });

  it('auto-discovers supportsBatch from /metadata on first request and coalesces subsequent waves into a batch POST', async () => {
    const metadataRequests: string[] = [];
    const batchPostCounts: number[] = [];
    let singleValidateRequests = 0;

    server = http.createServer((req, res) => {
      const url = req.url ?? '';
      if (req.method === 'GET' && url === '/fhir/metadata') {
        metadataRequests.push(url);
        res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
        res.end(JSON.stringify({
          resourceType: 'CapabilityStatement',
          fhirVersion: '4.0.1',
          rest: [{ mode: 'server', interaction: [{ code: 'batch' }] }],
        }));
        return;
      }
      if (req.method === 'GET' && url === '/fhir/metadata?mode=terminology') {
        res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
        res.end(JSON.stringify({ resourceType: 'TerminologyCapabilities', fhirVersion: '4.0.1' }));
        return;
      }
      if (req.method === 'GET' && url.startsWith('/fhir/ValueSet/$validate-code')) {
        singleValidateRequests++;
        res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
        res.end(JSON.stringify({
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        }));
        return;
      }
      if (req.method === 'POST' && url === '/fhir') {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        req.on('end', () => {
          const bundle = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            resourceType: string;
            type: string;
            entry: unknown[];
          };
          batchPostCounts.push(bundle.entry.length);
          res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
          res.end(JSON.stringify({
            resourceType: 'Bundle',
            type: 'batch-response',
            entry: bundle.entry.map(() => ({
              resource: {
                resourceType: 'Parameters',
                parameter: [{ name: 'result', valueBoolean: true }],
              },
              response: { status: '200 OK' },
            })),
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const serverUrl = `http://127.0.0.1:${port}/fhir`;

    // Default library mode: no custom transport, no manual probeTerminologyServerCapabilities() call
    setTerminologyHttpTransport(null);
    clearTerminologyServerCapabilitiesCache();

    const broker = new TerminologyRequestBroker({ batchOptions: { windowMs: 15, maxBatchSize: 20 } });
    const client = new TerminologyApiClient(
      { strategy: 'server-first', serverUrl },
      undefined,
      undefined,
      undefined,
      broker,
    );

    // Wave 1 triggers the background /metadata probe
    const wave1 = await client.validateCodeOutcome('c1', 'http://example.org/cs', 'http://example.org/vs', 'required');
    expect(wave1).toBe('valid');

    // Wait briefly for the fire-and-forget localhost probe to populate the cache
    for (let attempt = 0; attempt < 50 && !isTerminologyServerBatchSupported(serverUrl); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(isTerminologyServerBatchSupported(serverUrl)).toBe(true);
    expect(metadataRequests).toEqual(['/fhir/metadata']);

    // Wave 2 automatically coalesces concurrent $validate-code calls into 1 FHIR batch POST
    const wave2 = await Promise.all([
      client.validateCodeOutcome('c2', 'http://example.org/cs', 'http://example.org/vs', 'required'),
      client.validateCodeOutcome('c3', 'http://example.org/cs', 'http://example.org/vs', 'required'),
      client.validateCodeOutcome('c4', 'http://example.org/cs', 'http://example.org/vs', 'required'),
    ]);
    expect(wave2).toEqual(['valid', 'valid', 'valid']);
    expect(singleValidateRequests).toBe(1);
    expect(batchPostCounts).toEqual([3]);
  });
});
