export const MESSAGE_STATUSES: [string, string][] = [
  ['queued', 'Accepted and stored; waiting to be sent (also while the number reconnects).'],
  ['sending', 'Being sent right now.'],
  ['sent', 'Handed to WhatsApp over the linked connection.'],
  ['delivered', 'WhatsApp reported delivery to the recipient’s phone.'],
  ['read', 'The recipient read it (only if they have read receipts on).'],
  ['failed', 'Not sent: number not on WhatsApp, session disconnected, or WhatsApp rejected it. See `error`.'],
  ['unknown', 'The connection dropped mid-send. It may or may not have arrived; it is not resent automatically. A late receipt can still move it to delivered.'],
];

export const ERROR_CODES: [number, string, string][] = [
  [400, 'invalid_request', 'Missing or malformed field.'],
  [400, 'invalid_number', '`to` is not an international phone number.'],
  [401, 'unauthorized', 'Missing, invalid or revoked API key.'],
  [404, 'not_found', 'Session or message does not exist in your account.'],
  [409, 'session_not_connected', 'Scan the QR code for this number first.'],
  [409, 'idempotency_key_reused', 'Same Idempotency-Key, different request body.'],
  [429, 'rate_limited', 'Too many requests this minute; see Retry-After.'],
];

export function examples(base: string) {
  return {
    curlSend: `curl -X POST ${base}/v1/messages \\
  -H "Authorization: Bearer $HOPLINE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: order-1042-shipped" \\
  -d '{
    "sessionId": "YOUR_SESSION_ID",
    "to": "+8801712345678",
    "text": "Hi! Your order #1042 has shipped."
  }'`,

    sendResponse: `HTTP/1.1 202 Accepted
Location: /v1/messages/6f1c1f5e-4b0e-4a59-9a3b-1b2f0c7d9e21

{
  "id": "6f1c1f5e-4b0e-4a59-9a3b-1b2f0c7d9e21",
  "sessionId": "YOUR_SESSION_ID",
  "direction": "out",
  "to": "+8801712345678",
  "type": "text",
  "text": "Hi! Your order #1042 has shipped.",
  "status": "queued",
  "error": null,
  "createdAt": "2026-12-03T10:15:00.000Z",
  ...
}`,

    curlStatus: `curl ${base}/v1/messages/MESSAGE_ID \\
  -H "Authorization: Bearer $HOPLINE_API_KEY"`,

    laravelSend: `// .env
// HOPLINE_URL=${base}
// HOPLINE_API_KEY=hl_live_...
// HOPLINE_SESSION_ID=...

use Illuminate\\Support\\Facades\\Http;

$response = Http::withToken(env('HOPLINE_API_KEY'))
    ->withHeaders(['Idempotency-Key' => "order-{$order->id}-shipped"])
    ->timeout(10)
    // Safe to retry: the Idempotency-Key makes repeats return the same message.
    ->retry(3, 500, throw: false)
    ->post(env('HOPLINE_URL') . '/v1/messages', [
        'sessionId' => env('HOPLINE_SESSION_ID'),
        'to'        => '+8801712345678',
        'text'      => "Hi! Your order #{$order->id} has shipped.",
    ]);

if ($response->status() === 202) {
    $order->update(['whatsapp_message_id' => $response->json('id')]);
} else {
    logger()->warning('WhatsApp message rejected', [
        'code' => $response->json('error.code'),
        'message' => $response->json('error.message'),
    ]);
}`,

    laravelWebhook: `// routes/web.php  (exclude this path from CSRF in bootstrap/app.php:
//   ->withMiddleware(fn ($m) => $m->validateCsrfTokens(except: ['webhooks/hopline'])) )

use Illuminate\\Http\\Request;
use Illuminate\\Support\\Facades\\Cache;

Route::post('/webhooks/hopline', function (Request $request) {
    $payload   = $request->getContent();                 // raw body, unparsed
    $eventId   = (string) $request->header('Hopline-Event-Id');
    $timestamp = (int) $request->header('Hopline-Timestamp');
    preg_match('/v1=([0-9a-f]{64})/', (string) $request->header('Hopline-Signature'), $m);

    $expected = hash_hmac('sha256', "{$timestamp}.{$eventId}.{$payload}", env('HOPLINE_WEBHOOK_SECRET'));
    if (abs(time() - $timestamp) > 300 || empty($m[1]) || ! hash_equals($expected, $m[1])) {
        abort(400, 'Invalid signature');
    }
    if (! Cache::add("hopline-event:{$eventId}", true, now()->addDay())) {
        return response()->noContent();                  // already processed
    }

    $event = json_decode($payload, true);
    // e.g. dispatch(new HandleWhatsAppEvent($event['type'], $event['data']));
    return response()->noContent();
});`,

    receivedEvent: `{
  "id": "0b0f3c8e-6a6c-4d8f-9a55-2f0d4b1f7a10",
  "type": "message.received",
  "createdAt": "2026-12-03T10:16:02.000Z",
  "data": {
    "messageId": "c2a0d1f4-...",
    "sessionId": "YOUR_SESSION_ID",
    "from": "+8801712345678",
    "pushName": "Rahim",
    "type": "text",
    "text": "Is my order ready?",
    "waMessageId": "3EB0C4...",
    "timestamp": "2026-12-03T10:16:01.000Z"
  }
}`,

    statusEvent: `{
  "id": "9f8e7d6c-...",
  "type": "message.status",
  "createdAt": "2026-12-03T10:15:04.000Z",
  "data": {
    "messageId": "6f1c1f5e-4b0e-4a59-9a3b-1b2f0c7d9e21",
    "sessionId": "YOUR_SESSION_ID",
    "to": "+8801712345678",
    "status": "delivered",
    "error": null,
    "timestamp": "2026-12-03T10:15:04.000Z"
  }
}`,
  };
}
