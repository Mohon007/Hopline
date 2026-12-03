# Hopline API

Base URL: your deployment, e.g. `https://wa.example.com`. Authenticate every request with
`Authorization: Bearer <API key>` (create keys in the dashboard). Call the API only from your server.

## Send a text message: `POST /v1/messages`

| Field | Type | Notes |
|---|---|---|
| `sessionId` | UUID | From *Connected numbers* in the dashboard |
| `to` | string | International format with country code: `+8801712345678` |
| `text` | string | 1–4096 characters |

Optional header `Idempotency-Key` (1–255 visible ASCII chars, scoped to your account): repeating a request with the
same key and body returns the original message (`Idempotent-Replayed: true`); the same key with a different body
returns `409 idempotency_key_reused`.

`202 Accepted` means the message is durably stored and will be sent.

```bash
curl -X POST https://wa.example.com/v1/messages \
  -H "Authorization: Bearer $HOPLINE_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1042-shipped" \
  -d '{"sessionId":"YOUR_SESSION_ID","to":"+8801712345678","text":"Hi! Your order #1042 has shipped."}'
```

```json
{ "id": "6f1c1f5e-4b0e-4a59-9a3b-1b2f0c7d9e21", "sessionId": "…", "direction": "out", "to": "+8801712345678",
  "type": "text", "text": "Hi! Your order #1042 has shipped.", "status": "queued", "error": null, "createdAt": "…" }
```

### PHP / Laravel

```php
use Illuminate\Support\Facades\Http;

$response = Http::withToken(env('HOPLINE_API_KEY'))
    ->withHeaders(['Idempotency-Key' => "order-{$order->id}-shipped"])
    ->timeout(10)
    ->retry(3, 500, throw: false)          // safe: same Idempotency-Key => same message
    ->post(env('HOPLINE_URL') . '/v1/messages', [
        'sessionId' => env('HOPLINE_SESSION_ID'),
        'to'        => '+8801712345678',
        'text'      => "Hi! Your order #{$order->id} has shipped.",
    ]);

if ($response->status() === 202) {
    $order->update(['whatsapp_message_id' => $response->json('id')]);
} else {
    logger()->warning('WhatsApp message rejected', $response->json('error') ?? []);
}
```

## Message status: `GET /v1/messages/{id}`

| Status | Meaning |
|---|---|
| `queued` | Stored, waiting to send (also while the number reconnects) |
| `sending` | Being sent |
| `sent` | Handed to WhatsApp over the linked connection |
| `delivered` | WhatsApp reported delivery to the recipient's phone |
| `read` | Read by the recipient (if they have read receipts on) |
| `failed` | Not sent (number not on WhatsApp, session disconnected, rejected); see `error` |
| `unknown` | The connection dropped mid-send; it may or may not have arrived and is **not** resent automatically. A later receipt can still move it to `delivered`/`read` |

`GET /v1/sessions` lists your numbers and their connection status.

## Webhooks

Register an HTTPS endpoint in the dashboard. Each event is a JSON `POST`:

| Header | |
|---|---|
| `Hopline-Event-Id` | Unique per event and endpoint; deduplicate on it |
| `Hopline-Event-Type` | `message.received`, `message.status`, or `webhook.test` |
| `Hopline-Timestamp` | Unix seconds |
| `Hopline-Signature` | `t=<timestamp>,v1=<hex HMAC-SHA256(secret, "<timestamp>.<eventId>.<raw body>")>` |

Verify the signature against the **raw** body, reject timestamps older than 5 minutes, and answer `2xx` quickly.
Timeouts, network errors, `408`, `429` and `5xx` are retried with exponential backoff (8 attempts by default); other
`4xx` responses are not retried. Only `307`/`308` redirects are followed.

```php
// Laravel: routes/web.php  (exclude 'webhooks/hopline' from CSRF validation)
Route::post('/webhooks/hopline', function (Illuminate\Http\Request $request) {
    $payload   = $request->getContent();
    $eventId   = (string) $request->header('Hopline-Event-Id');
    $timestamp = (int) $request->header('Hopline-Timestamp');
    preg_match('/v1=([0-9a-f]{64})/', (string) $request->header('Hopline-Signature'), $m);
    $expected  = hash_hmac('sha256', "{$timestamp}.{$eventId}.{$payload}", env('HOPLINE_WEBHOOK_SECRET'));

    if (abs(time() - $timestamp) > 300 || empty($m[1]) || ! hash_equals($expected, $m[1])) {
        abort(400, 'Invalid signature');
    }
    if (! Illuminate\Support\Facades\Cache::add("hopline-event:{$eventId}", true, now()->addDay())) {
        return response()->noContent();     // duplicate delivery
    }
    $event = json_decode($payload, true);  // ['id','type','createdAt','data']
    return response()->noContent();
});
```

`message.received` data: `messageId`, `sessionId`, `from` (`+880…`), `pushName`, `type`, `text`, `waMessageId`, `timestamp`.
`message.status` data: `messageId`, `sessionId`, `to`, `status`, `error`, `timestamp`.

## Errors

`{"error":{"code":"…","message":"…"}}`

| HTTP | code | |
|---|---|---|
| 400 | `invalid_request` | Missing or malformed field |
| 400 | `invalid_number` | `to` is not an international number |
| 401 | `unauthorized` | Missing, invalid or revoked key |
| 404 | `not_found` | Session or message not in your account |
| 409 | `session_not_connected` | Scan the QR code first |
| 409 | `idempotency_key_reused` | Same key, different body |
| 429 | `rate_limited` | Per-account limit per minute; see `Retry-After` |
