// Tiny OpenAI-compatible chat endpoint for UI tests: replies by listing the user messages it was sent.
const http = require('http');
http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    if (req.url.includes('/models')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-model' }] })); return; }
    let j = {}; try { j = JSON.parse(body); } catch {}
    const users = (j.messages || []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : (m.content || []).map(p => p.text || '').join(' '))
      .map(t => t.replace(/\s+/g, ' ').trim()).filter(t => /^(alpha|beta|main)\b/i.test(t) || /\b(alpha|beta|main) (one|two|three)\b/i.test(t)).map(t => (t.match(/\b(alpha|beta|main) (one|two|three)\b/i) || [t.slice(0, 20)])[0]);
    const text = `SEEN[${users.join(', ')}] and here is a slow reply so switching can be tested while it streams.`;
    const words = text.split(' ');
    if (j.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const w of words) {
        res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: w + ' ' } }] })}\n\n`);
        await new Promise(r => setTimeout(r, 180));
      }
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    } else {
      await new Promise(r => setTimeout(r, 2500));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }));
    }
  });
}).listen(9911, '127.0.0.1', () => console.log('mock up'));
