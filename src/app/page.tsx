import { ADAPTERS } from "@/lib/providers";

const endpoints: [string, string, string][] = [
  ["POST", "/api/webhook/{provider}", "Ingest one delivery (or an array of up to 100). Requires an X-API-Key scoped to that provider."],
  ["GET", "/api/events", "Ingestion log, newest first. ?status=rejected&provider=&device_imei=&limit=&before="],
  ["GET", "/api/events/:id", "One delivery: raw payload, issues, and the PAXAFE records it produced."],
  ["GET", "/api/readings", "Stored PAXAFE records. ?device_imei=|device_id=|shipment_id=&provider=&from=&to=&limit="],
  ["GET", "/api/health", "Liveness and database readiness (no auth)."],
];

const responses: [string, string][] = [
  ["200", "accepted / partial / duplicate: stored or already stored. Do not retry."],
  ["207", "Batch: one result per item, in order."],
  ["400 413 415", "Malformed request (bad JSON, too large, wrong content type)."],
  ["401", "Missing, invalid or revoked API key."],
  ["403 / 404", "Key not scoped to this provider / unknown provider."],
  ["422", "rejected: payload unusable (e.g. no IMEI, no timestamp). Raw payload kept for audit."],
  ["503", "Transient failure. Nothing was committed; safe to retry (processing is idempotent)."],
];

export default function Home() {
  return (
    <main>
      <h1>PAXAFE · Device Integration API</h1>
      <p className="muted">Receives tracker and logger data from device providers, validates it, and stores normalized PAXAFE sensor and location records.</p>

      <h2>Providers</h2>
      <table>
        <tbody>
          {ADAPTERS.map((a) => (
            <tr key={a.slug}>
              <td><code>/api/webhook/{a.slug}</code></td>
              <td>{a.description} <span className="muted">· {a.provider} · {a.deviceType} · {a.transformVersion}</span></td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Endpoints</h2>
      <table>
        <tbody>
          {endpoints.map(([m, path, desc]) => (
            <tr key={path + m}>
              <td><code><span className="method">{m}</span> {path}</code></td>
              <td>{desc}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Example</h2>
      <pre>{`curl -X POST $BASE_URL/api/webhook/tive \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: $API_KEY" \\
  -d @payload.json`}</pre>

      <h2>Responses</h2>
      <table>
        <tbody>
          {responses.map(([code, desc]) => (
            <tr key={code}>
              <td><code>{code}</code></td>
              <td>{desc}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
