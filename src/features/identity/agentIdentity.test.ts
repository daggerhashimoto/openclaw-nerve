import { describe, expect, it } from 'vitest';
import { readAgentIdentityIcons, readAvatarPath, readAvatarDataUrl, readTextAvatar, agentAvatarProxyUrl } from './agentIdentity';

describe('readTextAvatar', () => {
  it('takes a short plain emoji', () => {
    expect(readTextAvatar('🦊')).toBe('🦊');
    expect(readTextAvatar(' 🪷 ')).toBe('🪷');
  });

  it('refuses long, spaced, marked or URL-shaped text, as OpenClaw does', () => {
    expect(readTextAvatar('javascript:alert(1)')).toBeNull();
    expect(readTextAvatar('a b')).toBeNull();
    expect(readTextAvatar('javascript')).toBeNull();
    expect(readTextAvatar('x\u200B\u200D')).toBeNull();
    expect(readTextAvatar('0123456789')).toBeNull();
    expect(readTextAvatar('blob:https://x/y')).toBeNull();
    expect(readTextAvatar('A')).toBeNull();
    expect(readTextAvatar('data:image/png;base64,AAAA')).toBeNull();
    expect(readTextAvatar('/avatar/bruno')).toBeNull();
  });

  it('keeps plain emoji and refuses joined emoji, whose zero-width joiner OpenClaw marks unsafe', () => {
    expect(readTextAvatar('🦊')).toBe('🦊');
    expect(readTextAvatar('👩‍💻')).toBeNull();
  });
});

describe('readAvatarPath', () => {
  it('takes a gateway avatar route, with or without a base path and revision', () => {
    expect(readAvatarPath('/avatar/bruno')).toBe('/avatar/bruno');
    expect(readAvatarPath('/ui/avatar/bruno')).toBe('/ui/avatar/bruno');
    expect(readAvatarPath('/openclaw/ui/avatar/bruno?v=1724')).toBe('/openclaw/ui/avatar/bruno?v=1724');
    expect(readAvatarPath('/avatar/bruno?v=1724')).toBe('/avatar/bruno?v=1724');
  });

  it('takes an avatar under a gateway base path, and refuses traversal shapes', () => {
    expect(readAvatarPath('/ui/avatar/bruno')).toBe('/ui/avatar/bruno');
    expect(readAvatarPath('/x/../avatar/bruno')).toBeNull();
    expect(readAvatarPath('/avatar/.')).toBeNull();
    expect(readAvatarPath('https://tracker.example/pixel')).toBeNull();
    expect(readAvatarPath('//host/avatar/bruno')).toBeNull();
    expect(readAvatarPath('/avatar/../etc/passwd')).toBeNull();
    expect(readAvatarPath('/avatar/bruno?next=/share')).toBeNull();
    expect(readAvatarPath('\\avatar\\bruno')).toBeNull();
    expect(readAvatarPath('data:image/png;base64,AAAA')).toBeNull();
  });
});

describe('readAvatarDataUrl', () => {
  it('takes a raster image data URL within the size bound', () => {
    expect(readAvatarDataUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(readAvatarDataUrl('data:image/svg+xml;base64,AAAA')).toBeNull();
  });

  it('accepts OpenClaw’s 2 MiB budget and refuses a single extra decoded byte', () => {
    const payload = 'A'.repeat(Math.floor((2 * 1024 * 1024) / 3) * 4);
    const atLimit = `data:image/png;base64,${payload}AAA=`;
    const overLimit = `data:image/png;base64,${payload}AAAA`;
    expect(readAvatarDataUrl(atLimit)).toBe(atLimit);
    expect(readAvatarDataUrl(overLimit)).toBeNull();
  });
});

describe('readAgentIdentityIcons', () => {
  it('reads emoji, gateway routes and data URLs onto their agents', () => {
    const icons = readAgentIdentityIcons({
      agents: [
        { id: 'vera', identity: { name: 'Vera', emoji: '🐙' } },
        { id: 'ada', identity: { name: 'Ada', textAvatar: '🦊' } },
        { id: 'bruno', identity: { name: 'Bruno', avatar: '/avatar/bruno' } },
        { id: 'oskar', identity: { name: 'Oskar', avatar: 'data:image/png;base64,AAAA' } },
      ],
    });
    expect(icons).toEqual({
      vera: { emoji: '🐙' },
      ada: { emoji: '🦊' },
      bruno: { avatarUrl: agentAvatarProxyUrl('/avatar/bruno') },
      oskar: { avatarUrl: 'data:image/png;base64,AAAA' },
    });
  });

  it('uses the next renderable image or text candidate instead of dropping the identity', () => {
    expect(readAgentIdentityIcons({
      agents: [{
        id: 'bruno',
        identity: {
          emoji: 'A',
          textAvatar: '🪷',
          avatarUrl: 'https://tracker.example/pixel',
          avatar: '/openclaw/ui/avatar/bruno',
        },
      }],
    })).toEqual({
      bruno: {
        emoji: '🪷',
        avatarUrl: '/api/agent-avatar?path=%2Fopenclaw%2Fui%2Favatar%2Fbruno',
      },
    });
  });

  it('leaves unsafe and missing art out, keeping the letters', () => {
    const icons = readAgentIdentityIcons({
      agents: [
        { id: 'ada', identity: { name: 'Ada', textAvatar: ' javascript:alert(1) ' } },
        { id: 'bruno', identity: { name: 'Bruno', avatar: 'https://tracker.example/pixel' } },
        { id: 'oskar', identity: { name: 'Oskar' } },
        { id: '', identity: { name: 'Nobody', textAvatar: '🦊' } },
      ],
    });
    expect(icons).toEqual({});
  });

  it('returns an empty map for a malformed answer', () => {
    expect(readAgentIdentityIcons(null)).toEqual({});
    expect(readAgentIdentityIcons({ agents: 'nope' })).toEqual({});
  });
});
