import { describe, expect, it } from 'vitest';
import { AcpBackend, AcpError, bridgeAcpTransport, fromAcpCatalog, isNpx, nativeAcpTransport, toWireParts } from './acp';
import { BridgeClient } from './bridgeClient';
import { CancelledError, pngPart, textPart } from './types';
import { createWebAdapter } from '../platform/webAdapter';
import type { AcpConversationOpenRequest, AcpSendRequest, FetchLike, PlatformAdapter, PromptPart } from '../platform/types';

const catalogDto = {
  models: [
    { value: 'alpha', name: 'Alpha' },
    { value: 'beta', name: 'beta' },
  ],
  defaultModel: 'beta',
  thoughtLevels: { alpha: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }], beta: [] },
};

/** A desktop adapter whose ACP commands are scripted (records every IPC payload). */
function desktopAdapter(script: { failSendAt?: number } = {}) {
  const log: Array<{ command: string; payload: unknown }> = [];
  let turns = 0;
  let conversations = 0;
  const adapter: PlatformAdapter = {
    ...createWebAdapter({ storage: null }),
    info: async () => ({
      runtime: 'tauri',
      os: 'macos',
      isMobile: false,
      supportsAcp: true,
      supportsKeychain: true,
      supportsBridgeServer: true,
      supportsNativeFiles: true,
    }),
    acpCatalog: async (target) => {
      log.push({ command: 'acp_catalog', payload: target });
      return catalogDto;
    },
    acpSend: async (request: AcpSendRequest) => {
      log.push({ command: 'acp_send', payload: request });
      return `reply to ${(request.parts[0] as { text: string }).text}`;
    },
    acpConversationOpen: async (request: AcpConversationOpenRequest) => {
      log.push({ command: 'acp_conversation_open', payload: request });
      return `c${++conversations}`;
    },
    acpConversationSend: async (request) => {
      log.push({ command: 'acp_conversation_send', payload: request });
      turns += 1;
      if (script.failSendAt === turns) throw 'ACP agent exited (code 1)';
      return `turn ${turns}`;
    },
    acpConversationClose: async (conversationId) => {
      log.push({ command: 'acp_conversation_close', payload: { conversationId } });
    },
  };
  return { adapter, log };
}

describe('isNpx', () => {
  it('detects npx by the command basename only', () => {
    expect(isNpx('npx')).toBe(true);
    expect(isNpx('  npx ')).toBe(true);
    expect(isNpx('/usr/local/bin/npx')).toBe(true);
    expect(isNpx('C:\\Program Files\\nodejs\\npx.cmd')).toBe(true);
    expect(isNpx('"C:\\Program Files\\nodejs\\npx.cmd"')).toBe(true);
    expect(isNpx('NPX.CMD')).toBe(true);
    expect(isNpx('agy')).toBe(false);
    expect(isNpx('claude-agent-acp')).toBe(false);
    expect(isNpx('/opt/npx-tools/agy')).toBe(false);
    expect(isNpx('')).toBe(false);
  });
});

describe('wire conversion', () => {
  it('maps prompt parts and catalogs to the contract shapes', () => {
    const parts = toWireParts([textPart('a'), pngPart('QUJD')]);
    expect(parts).toEqual<PromptPart[]>([
      { type: 'text', text: 'a' },
      { type: 'png', dataBase64: 'QUJD' },
    ]);
    expect(fromAcpCatalog(catalogDto)).toEqual({
      models: ['alpha', 'beta'],
      thoughtLevels: ['low', 'high'],
      modelNames: { alpha: 'Alpha' },
      modelThoughtLevels: { alpha: ['low', 'high'], beta: [] },
      defaultModel: 'beta',
    });
  });
});

describe('AcpBackend over desktop IPC', () => {
  it('fetches the catalog and sends one-shot requests with the contract payload', async () => {
    const { adapter, log } = desktopAdapter();
    const backend = new AcpBackend({ command: ' agy ', arguments: ' acp ' }, nativeAcpTransport(adapter));
    expect(backend.kind).toBe('acp');
    expect(backend.isNpx).toBe(false);
    const catalog = await backend.fetchModels();
    expect(catalog.models).toEqual(['alpha', 'beta']);
    expect(log[0]).toEqual({ command: 'acp_catalog', payload: { command: 'agy', arguments: 'acp' } });

    expect(await backend.send([textPart('hello'), pngPart('UE5H')], { model: 'alpha', thoughtLevel: 'high' })).toBe('reply to hello');
    expect(log[1]).toEqual({
      command: 'acp_send',
      payload: {
        command: 'agy',
        arguments: 'acp',
        model: 'alpha',
        thoughtLevel: 'high',
        parts: [
          { type: 'text', text: 'hello' },
          { type: 'png', dataBase64: 'UE5H' },
        ],
      },
    });
  });

  it('multi-turn conversation keeps one session and becomes unusable after a failed turn', async () => {
    const { adapter, log } = desktopAdapter({ failSendAt: 2 });
    const backend = new AcpBackend({ command: 'agy', arguments: 'acp' }, nativeAcpTransport(adapter));
    const conversation = await backend.openConversation({ model: 'alpha', thoughtLevel: 'low' });
    expect(log[0]).toEqual({ command: 'acp_conversation_open', payload: { command: 'agy', arguments: 'acp', model: 'alpha', thoughtLevel: 'low' } });
    expect(await conversation.send([textPart('one')])).toBe('turn 1');
    expect(conversation.isUsable).toBe(true);

    const error = await conversation.send([textPart('two')]).catch((e) => e);
    expect(error).toBeInstanceOf(AcpError);
    expect(error.message).toBe('ACP agent exited (code 1)');
    expect(conversation.isUsable).toBe(false);
    expect(log.at(-1)).toEqual({ command: 'acp_conversation_close', payload: { conversationId: 'c1' } });
    await expect(conversation.send([textPart('three')])).rejects.toBeInstanceOf(CancelledError);
  });

  it('cancelling a turn stops waiting, closes the session and marks it unusable', async () => {
    const { adapter, log } = desktopAdapter();
    let release: (text: string) => void = () => undefined;
    adapter.acpConversationSend = () => new Promise((resolve) => (release = resolve));
    const conversation = await new AcpBackend({ command: 'agy', arguments: 'acp' }, nativeAcpTransport(adapter)).openConversation({ model: 'm' });
    const controller = new AbortController();
    const pending = conversation.send([textPart('slow')], controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(CancelledError);
    release('late');
    expect(conversation.isUsable).toBe(false);
    expect(log.some((l) => l.command === 'acp_conversation_close')).toBe(true);
  });

  it('an empty agent reply is an error', async () => {
    const { adapter } = desktopAdapter();
    adapter.acpSend = async () => '   ';
    await expect(new AcpBackend({ command: 'agy', arguments: '' }, nativeAcpTransport(adapter)).send([textPart('x')], { model: 'm' })).rejects.toBeInstanceOf(AcpError);
  });
});

describe('AcpBackend through the Companion Bridge (Web / mobile)', () => {
  it('runs the same backend over REST', async () => {
    const paths: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      const path = new URL(url).pathname;
      paths.push(`${init?.method} ${path}`);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (path === '/v1/acp/catalog') return Response.json(catalogDto);
      if (path === '/v1/acp/send') return Response.json({ text: `bridge:${body.parts[0].text}:${body.model}` });
      if (path === '/v1/acp/conversations') return Response.json({ conversationId: 'b1' });
      if (path.endsWith('/send')) return Response.json({ text: `turn:${body.parts[0].text}` });
      if (init?.method === 'DELETE') return Response.json({ ok: true });
      return new Response('{}', { status: 404 });
    };
    const backend = new AcpBackend({ command: 'npx', arguments: '-y @agentclientprotocol/codex-acp' }, bridgeAcpTransport(new BridgeClient({ url: 'http://192.168.1.10:18420', token: 't', fetchFn })));
    expect(backend.isNpx).toBe(true);
    expect((await backend.fetchModels()).defaultModel).toBe('beta');
    expect(await backend.send([textPart('q')], { model: 'alpha' })).toBe('bridge:q:alpha');
    const conversation = await backend.openConversation({ model: 'alpha' });
    expect(await conversation.send([textPart('t1')])).toBe('turn:t1');
    conversation.close();
    await Promise.resolve();
    expect(paths).toEqual([
      'POST /v1/acp/catalog',
      'POST /v1/acp/send',
      'POST /v1/acp/conversations',
      'POST /v1/acp/conversations/b1/send',
      'DELETE /v1/acp/conversations/b1',
    ]);
  });

  it('a bridge failure makes the conversation unusable', async () => {
    const fetchFn: FetchLike = async (url) => {
      if (new URL(url).pathname === '/v1/acp/conversations') return Response.json({ conversationId: 'b2' });
      if (url.endsWith('/send')) return Response.json({ error: 'agent crashed' }, { status: 502 });
      return Response.json({ ok: true });
    };
    const conversation = await new AcpBackend({ command: 'agy', arguments: 'acp' }, bridgeAcpTransport(new BridgeClient({ url: '127.0.0.1:18420', token: 't', fetchFn }))).openConversation({ model: 'm' });
    await expect(conversation.send([textPart('x')])).rejects.toMatchObject({ kind: 'upstream', status: 502 });
    expect(conversation.isUsable).toBe(false);
  });
});

describe('AcpBackend sandboxDir (L2 read-only reference copy)', () => {
  it('passes sandboxDir to acp_send and acp_conversation_open on the desktop', async () => {
    const { adapter, log } = desktopAdapter();
    const backend = new AcpBackend({ command: 'agy', arguments: 'acp' }, nativeAcpTransport(adapter));
    expect(backend.acceptsSandbox).toBe(true);
    const dir = '/tmp/Sumink-ACP/docs/abc/ref';
    await backend.send([textPart('q')], { model: 'alpha', sandboxDir: dir });
    expect((log[0].payload as AcpSendRequest).sandboxDir).toBe(dir);
    const conversation = await backend.openConversation({ model: 'alpha', sandboxDir: ` ${dir} ` });
    expect((log[1].payload as AcpConversationOpenRequest).sandboxDir).toBe(dir);
    expect((conversation as unknown as { sandboxDir: string | null }).sandboxDir).toBe(dir);
    // No sandbox: the field is omitted (the agent keeps its deny-all policy).
    await backend.send([textPart('plain')], { model: 'alpha', sandboxDir: null });
    expect('sandboxDir' in (log[2].payload as object)).toBe(false);
  });

  it('never forwards a local sandboxDir through the Companion Bridge', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn: FetchLike = async (url, init) => {
      const path = new URL(url).pathname;
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      if (path === '/v1/acp/send') return Response.json({ text: 'ok' });
      if (path === '/v1/acp/conversations') return Response.json({ conversationId: 'b9' });
      return Response.json({ ok: true });
    };
    const backend = new AcpBackend({ command: 'agy', arguments: 'acp' }, bridgeAcpTransport(new BridgeClient({ url: 'http://127.0.0.1:18420', token: 't', fetchFn })));
    expect(backend.acceptsSandbox).toBe(false);
    await backend.send([textPart('q')], { model: 'm', sandboxDir: '/Users/me/.ssh' });
    await backend.openConversation({ model: 'm', sandboxDir: '/Users/me/.ssh' });
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expect(body).not.toHaveProperty('sandboxDir');
  });
});
