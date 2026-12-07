/** Tests for native push settings resolution. */
import { describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  expandHome,
  parseGoogleServices,
  parseServiceAccount,
  resolveNativePushStatus,
  type NativePushEnv,
} from './settings.js';

const PACKAGE = 'io.github.daggerhashimoto.nerve';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: apnsPrivateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const apnsKeyPem = apnsPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const serviceAccount = {
  type: 'service_account',
  project_id: 'nerve-calls',
  private_key_id: 'abc',
  private_key: privateKeyPem,
  client_email: 'nerve@nerve-calls.iam.gserviceaccount.com',
  token_uri: 'https://oauth2.googleapis.com/token',
};

const googleServices = {
  project_info: { project_number: '123456789012', project_id: 'nerve-calls' },
  client: [
    {
      client_info: {
        mobilesdk_app_id: '1:123456789012:android:other00000000',
        android_client_info: { package_name: 'com.example.other' },
      },
      api_key: [{ current_key: 'AIzaOther' }],
    },
    {
      client_info: {
        mobilesdk_app_id: '1:123456789012:android:abcdef0123456789',
        android_client_info: { package_name: PACKAGE },
      },
      api_key: [{ current_key: 'AIzaSyTestKey' }],
    },
  ],
};

function env(overrides: Partial<NativePushEnv> = {}): NativePushEnv {
  return {
    provider: 'fcm',
    fcmServiceAccountFile: '/secrets/sa.json',
    fcmClientConfigFile: '/secrets/google-services.json',
    fcmAppId: '',
    fcmApiKey: '',
    fcmSenderId: '',
    androidPackage: PACKAGE,
    apnsKeyFile: '/secrets/apns.p8',
    apnsKeyId: 'ABC123DEFG',
    apnsTeamId: 'TEAM123456',
    apnsTopic: '',
    apnsEnvironment: 'production',
    iosBundleId: PACKAGE,
    ...overrides,
  };
}

function files(map: Record<string, unknown>) {
  return (filePath: string): string => {
    if (!(filePath in map)) {
      const err = new Error('missing') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    const value = map[filePath];
    return typeof value === 'string' ? value : JSON.stringify(value);
  };
}

const goodFiles = files({
  '/secrets/sa.json': serviceAccount,
  '/secrets/google-services.json': googleServices,
  '/secrets/apns.p8': apnsKeyPem,
});

describe('resolveNativePushStatus', () => {
  it('is off by default', () => {
    for (const provider of ['', 'off', 'false', 'none']) {
      const status = resolveNativePushStatus(env({ provider }), goodFiles);
      expect(status.enabled).toBe(false);
    }
  });

  it('rejects an unknown provider', () => {
    const status = resolveNativePushStatus(env({ provider: 'pigeon' }), goodFiles);
    expect(status).toMatchObject({ enabled: false });
    expect(!status.enabled && status.reason).toMatch(/Unknown NERVE_NATIVE_PUSH provider/);
  });

  it('loads the service account and the app settings for the package', () => {
    const status = resolveNativePushStatus(env(), goodFiles);
    expect(status.enabled).toBe(true);
    if (!status.enabled) return;
    expect(status.providers).toEqual(['fcm']);
    expect(status.fcm!.client).toEqual({
      projectId: 'nerve-calls',
      applicationId: '1:123456789012:android:abcdef0123456789',
      apiKey: 'AIzaSyTestKey',
      senderId: '123456789012',
    });
    expect(status.fcm!.serviceAccount.clientEmail).toBe(serviceAccount.client_email);
    expect(status.apns).toBeUndefined();
  });

  it('loads APNs token-auth settings for iOS', () => {
    const status = resolveNativePushStatus(env({ provider: 'apns' }), goodFiles);
    expect(status.enabled).toBe(true);
    if (!status.enabled) return;
    expect(status.providers).toEqual(['apns']);
    expect(status.apns).toMatchObject({
      keyId: 'ABC123DEFG',
      teamId: 'TEAM123456',
      topic: `${PACKAGE}.voip`,
      environment: 'production',
    });
    expect(status.apns!.privateKey).toContain('PRIVATE KEY');
    expect(status.fcm).toBeUndefined();
  });

  it('loads both providers from fcm,apns', () => {
    const status = resolveNativePushStatus(env({ provider: 'fcm, apns' }), goodFiles);
    expect(status.enabled).toBe(true);
    if (!status.enabled) return;
    expect(status.providers).toEqual(['fcm', 'apns']);
    expect(status.fcm).toBeDefined();
    expect(status.apns).toBeDefined();
  });

  it('honours an explicit APNs topic and sandbox environment', () => {
    const status = resolveNativePushStatus(env({
      provider: 'apns',
      apnsTopic: 'zone.nerve.ios.voip',
      apnsEnvironment: 'sandbox',
    }), goodFiles);
    expect(status.enabled).toBe(true);
    if (status.enabled) expect(status.apns).toMatchObject({ topic: 'zone.nerve.ios.voip', environment: 'sandbox' });
  });

  it('explains a missing or invalid APNs key setup', () => {
    const missing = resolveNativePushStatus(env({ provider: 'apns', apnsKeyFile: '' }), goodFiles);
    expect(!missing.enabled && missing.reason).toMatch(/NERVE_APNS_KEY_FILE is not set/);

    const noKeyId = resolveNativePushStatus(env({ provider: 'apns', apnsKeyId: '' }), goodFiles);
    expect(!noKeyId.enabled && noKeyId.reason).toMatch(/NERVE_APNS_KEY_ID is not set/);

    const badKeyId = resolveNativePushStatus(env({ provider: 'apns', apnsKeyId: 'short' }), goodFiles);
    expect(!badKeyId.enabled && badKeyId.reason).toMatch(/10-character Key ID/);

    const badEnv = resolveNativePushStatus(env({ provider: 'apns', apnsEnvironment: 'staging' }), goodFiles);
    expect(!badEnv.enabled && badEnv.reason).toMatch(/NERVE_APNS_ENVIRONMENT must be production or sandbox/);
  });

  it('rejects an RSA APNs key', () => {
    const status = resolveNativePushStatus(env({ provider: 'apns' }), files({
      '/secrets/apns.p8': privateKeyPem,
    }));
    expect(!status.enabled && status.reason).toMatch(/must be an EC key/);
  });

  it('accepts explicit app settings instead of google-services.json', () => {
    const status = resolveNativePushStatus(env({
      fcmClientConfigFile: '',
      fcmAppId: '1:123456789012:android:abcdef0123456789',
      fcmApiKey: 'AIzaSyTestKey',
      fcmSenderId: '123456789012',
    }), goodFiles);
    expect(status.enabled).toBe(true);
    if (status.enabled) expect(status.fcm!.client.projectId).toBe('nerve-calls');
  });

  it('explains a missing or unreadable service account', () => {
    const missing = resolveNativePushStatus(env({ fcmServiceAccountFile: '' }), goodFiles);
    expect(!missing.enabled && missing.reason).toMatch(/NERVE_FCM_SERVICE_ACCOUNT is not set/);

    const unreadable = resolveNativePushStatus(env({ fcmServiceAccountFile: '/nope.json' }), goodFiles);
    expect(!unreadable.enabled && unreadable.reason).toMatch(/Could not read NERVE_FCM_SERVICE_ACCOUNT \(\/nope.json\): ENOENT/);

    const notJson = resolveNativePushStatus(env(), files({ '/secrets/sa.json': '{oops', '/secrets/google-services.json': googleServices }));
    expect(!notJson.enabled && notJson.reason).toMatch(/not valid JSON/);
  });

  it('expands ~/ in file paths, since .env values are not shell-expanded', () => {
    const home = os.homedir();
    expect(expandHome('~/.nerve/native/sa.json')).toBe(path.join(home, '.nerve/native/sa.json'));
    expect(expandHome('/abs/sa.json')).toBe('/abs/sa.json');
    const status = resolveNativePushStatus(env({ fcmServiceAccountFile: '~/sa.json', fcmClientConfigFile: '~/gs.json' }), files({
      [path.join(home, 'sa.json')]: serviceAccount,
      [path.join(home, 'gs.json')]: googleServices,
    }));
    expect(status.enabled).toBe(true);
  });

  it('requires app settings', () => {
    const status = resolveNativePushStatus(env({ fcmClientConfigFile: '' }), goodFiles);
    expect(!status.enabled && status.reason).toMatch(/NERVE_FCM_CLIENT_CONFIG/);
  });

  it('refuses a service account from another project', () => {
    const status = resolveNativePushStatus(env(), files({
      '/secrets/sa.json': { ...serviceAccount, project_id: 'someone-else' },
      '/secrets/google-services.json': googleServices,
    }));
    expect(!status.enabled && status.reason).toMatch(/belongs to project someone-else/);
  });
});

describe('parseServiceAccount', () => {
  it('restores escaped newlines in the private key', () => {
    const escaped = { ...serviceAccount, private_key: privateKeyPem.replace(/\n/g, '\\n') };
    expect(parseServiceAccount(escaped).privateKey).toBe(privateKeyPem);
  });

  it('rejects other credential types and missing fields', () => {
    expect(() => parseServiceAccount({ ...serviceAccount, type: 'authorized_user' })).toThrow(/service-account key/);
    expect(() => parseServiceAccount({ ...serviceAccount, client_email: '' })).toThrow(/client_email/);
    expect(() => parseServiceAccount({ ...serviceAccount, private_key: 'x' })).toThrow(/private_key/);
    expect(() => parseServiceAccount({ ...serviceAccount, token_uri: 'http://evil' })).toThrow(/https/);
  });

  it('rejects a private key that does not parse', () => {
    // Looks like a PEM (has the marker) but the body is truncated.
    const truncated = privateKeyPem.slice(0, 200) + '\n-----END PRIVATE KEY-----\n';
    expect(() => parseServiceAccount({ ...serviceAccount, private_key: truncated })).toThrow(/not a valid PEM private key/);
    const garbage = '-----BEGIN PRIVATE KEY-----\nnot base64 at all\n-----END PRIVATE KEY-----\n';
    expect(() => parseServiceAccount({ ...serviceAccount, private_key: garbage })).toThrow(/not a valid PEM private key/);
  });

  it('rejects a private key that is not RSA', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => parseServiceAccount({ ...serviceAccount, private_key: ec })).toThrow(/must be an RSA key \(got ec\)/);
  });

  it('accepts only Google\'s token endpoint', () => {
    expect(parseServiceAccount({ ...serviceAccount, token_uri: undefined }).tokenUri).toBe('https://oauth2.googleapis.com/token');
    expect(parseServiceAccount(serviceAccount).tokenUri).toBe('https://oauth2.googleapis.com/token');
    for (const tokenUri of [
      'https://evil.example/token',
      'https://oauth2.googleapis.com.evil.example/token',
      'https://oauth2.googleapis.com:8443/token',
      'https://user:pass@oauth2.googleapis.com/token',
      'not a url',
    ]) {
      expect(() => parseServiceAccount({ ...serviceAccount, token_uri: tokenUri })).toThrow(/token_uri/);
    }
  });
});

describe('resolveNativePushStatus with a broken key', () => {
  it('reports misconfigured instead of enabled', () => {
    const broken = { ...serviceAccount, private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n' };
    const status = resolveNativePushStatus(env(), files({
      '/secrets/sa.json': broken,
      '/secrets/google-services.json': googleServices,
    }));
    expect(status.enabled).toBe(false);
    expect(!status.enabled && status.reason).toMatch(/misconfigured: The service-account private_key is not a valid PEM private key/);
  });
});

describe('parseGoogleServices', () => {
  it('reports a missing package', () => {
    expect(() => parseGoogleServices(googleServices, 'com.missing')).toThrow(/no Android app with package name com.missing/);
  });

  it('validates the app id shape', () => {
    const broken = structuredClone(googleServices);
    broken.client[1].client_info.mobilesdk_app_id = 'web-app-id';
    expect(() => parseGoogleServices(broken, PACKAGE)).toThrow(/app id/);
  });
});
