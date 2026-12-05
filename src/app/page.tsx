import { ADAPTERS } from "@/lib/providers";

const endpoints: [string, string, string][] = [
  ["POST", "/api/webhook/{provider}", "Ingest one delivery (or an array of up to 100). Requires an X-API-Key scoped to that provider."],
  ["GET", "/api/events", "Ingestion log, newest first. ?status=rejected&provider=&device_imei=&limit=&cursor="],
  ["GET", "/api/events/:id", "One delivery: raw payload, issues, and the PAXAFE records it produced."],
  ["GET", "/api/readings", "Stored PAXAFE records. Requires device_imei, device_id or shipment_id; optional provider, from, to, limit."],
  ["GET", "/api/health", "Liveness and database readiness. The only endpoint without an API key."],
];

const responses: [string, string][] = [
  ["200", "accepted / partial: stored. duplicate: already stored. conflict: a different reading already exists for that device and time. Do not retry."],
  ["207", "Batch: one result per item, in order. Retry only items with status \"error\"."],
  ["400 413 415", "Malformed request: bad JSON, nesting over 32 levels, a U+0000 character, a bad batch size, too large, or wrong content type."],
  ["401", "Missing, invalid or revoked API key."],
  ["403 / 404", "Key not scoped to this provider / unknown provider."],
  ["422", "rejected: payload unusable (e.g. no IMEI, no timestamp). Raw payload kept for audit. Do not retry."],
  ["503", "Transient failure; nothing from this delivery was committed. Safe to retry."],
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
