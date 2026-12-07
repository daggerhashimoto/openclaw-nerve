/**
 * Native push settings: which providers are on and the credentials they need.
 * Read from `config.nativePush` (env) and the files it points at.
 *
 * Android uses Firebase Cloud Messaging and needs the service-account JSON
 * (secret) plus the app's public client settings. iOS uses APNs token auth and
 * needs the Apple `.p8` key (secret), its Key ID and the Team ID.
 *
 * - Nothing secret is ever sent to a client. The Android app fetches only the
 *   public Firebase identifiers from `GET /api/native/config`.
 * - `NERVE_NATIVE_PUSH` accepts `fcm`, `apns`, or both (`fcm,apns`).
 * @module
 */

import { createPrivateKey } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class NativePushConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NativePushConfigError';
  }
}

export type NativePushProviderName = 'fcm' | 'apns';
export type ApnsEnvironment = 'production' | 'sandbox';

/** Firebase settings the Android app needs to start Firebase Messaging. */
export interface FcmClientConfig {
  projectId: string;
  /** Firebase Android app id, `1:<number>:android:<hex>`. */
  applicationId: string;
  apiKey: string;
  /** GCM sender id: the Firebase project number. */
  senderId: string;
}

export interface FcmServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

export interface FcmSettings {
  client: FcmClientConfig;
  serviceAccount: FcmServiceAccount;
}

/** APNs token-auth settings. The private key never leaves the server. */
export interface ApnsSettings {
  keyId: string;
  teamId: string;
  privateKey: string;
  /** APNs topic for the VoIP push, normally `<bundle id>.voip`. */
  topic: string;
  /** Default environment for devices that do not report one. */
  environment: ApnsEnvironment;
}

export type NativePushStatus =
  | {
    enabled: true;
    providers: NativePushProviderName[];
    fcm?: FcmSettings;
    apns?: ApnsSettings;
  }
  | { enabled: false; reason: string };

/** The env-derived input, shaped like `config.nativePush`. */
export interface NativePushEnv {
  provider: string;
  fcmServiceAccountFile: string;
  fcmClientConfigFile: string;
  fcmAppId: string;
  fcmApiKey: string;
  fcmSenderId: string;
  androidPackage: string;
  apnsKeyFile: string;
  apnsKeyId: string;
  apnsTeamId: string;
  apnsTopic: string;
  apnsEnvironment: string;
  iosBundleId: string;
}

const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const GOOGLE_TOKEN_ORIGIN = 'https://oauth2.googleapis.com';
const APNS_KEY_ID_RE = /^[A-Z0-9]{10}$/;
const APNS_TOPIC_RE = /^[A-Za-z0-9.-]+$/;

/**
 * The service account's private key, signed with RS256 to get access tokens.
 * Parse it now so a truncated or mangled PEM reads as misconfigured at
 * startup instead of failing every send.
 */
function checkPrivateKey(privateKey: string): void {
  let keyType: string | undefined;
  try {
    keyType = createPrivateKey(privateKey).asymmetricKeyType;
  } catch {
    throw new NativePushConfigError('The service-account private_key is not a valid PEM private key');
  }
  if (keyType !== 'rsa') {
    throw new NativePushConfigError(`The service-account private_key must be an RSA key (got ${keyType ?? 'unknown'})`);
  }
}

/**
 * The OAuth endpoint the signed assertion is posted to. It receives a bearer
 * credential, so only Google's token endpoint is accepted.
 */
function checkTokenUri(tokenUri: string): void {
  let url: URL;
  try {
    url = new URL(tokenUri);
  } catch {
    throw new NativePushConfigError('The service-account token_uri is not a URL');
  }
  if (url.protocol !== 'https:') throw new NativePushConfigError('The service-account token_uri must be https');
  if (url.origin !== GOOGLE_TOKEN_ORIGIN || url.username || url.password) {
    throw new NativePushConfigError(`The service-account token_uri must be on ${GOOGLE_TOKEN_ORIGIN}/`);
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Validate a Firebase service-account key file's contents. */
export function parseServiceAccount(json: unknown): FcmServiceAccount {
  const data = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  if (str(data.type) && str(data.type) !== 'service_account') {
    throw new NativePushConfigError('NERVE_FCM_SERVICE_ACCOUNT is not a service-account key (type is not "service_account")');
  }
  const projectId = str(data.project_id);
  const clientEmail = str(data.client_email);
  // Keys pasted through some editors arrive with literal "\n" sequences.
  const privateKey = (typeof data.private_key === 'string' ? data.private_key : '').replace(/\\n/g, '\n');
  const tokenUri = str(data.token_uri) || GOOGLE_TOKEN_URI;
  if (!projectId) throw new NativePushConfigError('The service-account key has no project_id');
  if (!clientEmail) throw new NativePushConfigError('The service-account key has no client_email');
  if (!privateKey.includes('PRIVATE KEY')) throw new NativePushConfigError('The service-account key has no private_key');
  checkPrivateKey(privateKey);
  checkTokenUri(tokenUri);
  return { projectId, clientEmail, privateKey, tokenUri };
}

/**
 * Read the client settings for `packageName` from a `google-services.json`
 * (Firebase console → Project settings → Your apps → Android).
 */
export function parseGoogleServices(json: unknown, packageName: string): FcmClientConfig {
  const data = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const info = (data.project_info ?? {}) as Record<string, unknown>;
  const clients = Array.isArray(data.client) ? data.client as Array<Record<string, unknown>> : [];
  const client = clients.find((entry) => {
    const clientInfo = (entry.client_info ?? {}) as Record<string, unknown>;
    const android = (clientInfo.android_client_info ?? {}) as Record<string, unknown>;
    return str(android.package_name) === packageName;
  });
  if (!client) {
    throw new NativePushConfigError(`google-services.json has no Android app with package name ${packageName}`);
  }
  const clientInfo = (client.client_info ?? {}) as Record<string, unknown>;
  const apiKeys = Array.isArray(client.api_key) ? client.api_key as Array<Record<string, unknown>> : [];
  const result: FcmClientConfig = {
    projectId: str(info.project_id),
    applicationId: str(clientInfo.mobilesdk_app_id),
    apiKey: str(apiKeys[0]?.current_key),
    senderId: str(info.project_number),
  };
  validateClientConfig(result);
  return result;
}

export function validateClientConfig(client: FcmClientConfig): void {
  if (!client.projectId) throw new NativePushConfigError('Firebase client settings have no project id');
  if (!/^1:\d+:android:[0-9a-f]+$/i.test(client.applicationId)) {
    throw new NativePushConfigError('Firebase app id must look like 1:<number>:android:<hex>');
  }
  if (!client.apiKey) throw new NativePushConfigError('Firebase client settings have no API key');
  if (!/^\d+$/.test(client.senderId)) throw new NativePushConfigError('Firebase sender id must be the numeric project number');
}

/**
 * Validate an APNs auth key (`.p8`). Token auth needs an EC P-256 key; an RSA
 * or truncated key would only fail at send time, so reject it at startup.
 */
export function parseApnsKey(pem: string): string {
  if (!pem.includes('PRIVATE KEY')) {
    throw new NativePushConfigError('NERVE_APNS_KEY_FILE is not a PEM private key');
  }
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new NativePushConfigError('NERVE_APNS_KEY_FILE is not a valid PEM private key');
  }
  if (key.asymmetricKeyType !== 'ec') {
    throw new NativePushConfigError(`NERVE_APNS_KEY_FILE must be an EC key (got ${key.asymmetricKeyType ?? 'unknown'})`);
  }
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (curve && curve !== 'prime256v1' && curve !== 'P-256') {
    throw new NativePushConfigError(`NERVE_APNS_KEY_FILE must use P-256 (got ${curve})`);
  }
  return pem;
}

export function parseApnsEnvironment(value: string): ApnsEnvironment {
  const environment = value.trim().toLowerCase() || 'production';
  if (environment !== 'production' && environment !== 'sandbox') {
    throw new NativePushConfigError('NERVE_APNS_ENVIRONMENT must be production or sandbox');
  }
  return environment;
}

type ReadFile = (filePath: string) => string;

const defaultReadFile: ReadFile = (filePath) => fs.readFileSync(filePath, 'utf8');

/** `.env` values aren't shell-expanded, so expand a leading `~/` here. */
export function expandHome(filePath: string): string {
  return filePath === '~' || filePath.startsWith('~/') ? path.join(os.homedir(), filePath.slice(1)) : filePath;
}

function readFileText(filePath: string, label: string, readFile: ReadFile): string {
  try {
    return readFile(expandHome(filePath));
  } catch (err) {
    throw new NativePushConfigError(`Could not read ${label} (${filePath}): ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
}

function readJsonFile(filePath: string, label: string, readFile: ReadFile): unknown {
  const raw = readFileText(filePath, label, readFile);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new NativePushConfigError(`${label} (${filePath}) is not valid JSON`);
  }
}

function resolveFcm(env: NativePushEnv, readFile: ReadFile): FcmSettings {
  if (!env.fcmServiceAccountFile) {
    throw new NativePushConfigError('NERVE_FCM_SERVICE_ACCOUNT is not set');
  }
  const serviceAccount = parseServiceAccount(
    readJsonFile(env.fcmServiceAccountFile, 'NERVE_FCM_SERVICE_ACCOUNT', readFile),
  );

  let client: FcmClientConfig;
  if (env.fcmClientConfigFile) {
    client = parseGoogleServices(
      readJsonFile(env.fcmClientConfigFile, 'NERVE_FCM_CLIENT_CONFIG', readFile),
      env.androidPackage,
    );
  } else if (env.fcmAppId || env.fcmApiKey || env.fcmSenderId) {
    client = {
      projectId: serviceAccount.projectId,
      applicationId: env.fcmAppId.trim(),
      apiKey: env.fcmApiKey.trim(),
      senderId: env.fcmSenderId.trim(),
    };
    validateClientConfig(client);
  } else {
    throw new NativePushConfigError(
      'Set NERVE_FCM_CLIENT_CONFIG to the app\'s google-services.json, or NERVE_FCM_APP_ID, NERVE_FCM_API_KEY and NERVE_FCM_SENDER_ID',
    );
  }

  if (client.projectId !== serviceAccount.projectId) {
    throw new NativePushConfigError(
      `The service account belongs to project ${serviceAccount.projectId}, but the app settings are for ${client.projectId}`,
    );
  }
  return { client, serviceAccount };
}

function resolveApns(env: NativePushEnv, readFile: ReadFile): ApnsSettings {
  if (!env.apnsKeyFile) throw new NativePushConfigError('NERVE_APNS_KEY_FILE is not set');
  if (!env.apnsKeyId) throw new NativePushConfigError('NERVE_APNS_KEY_ID is not set');
  if (!env.apnsTeamId) throw new NativePushConfigError('NERVE_APNS_TEAM_ID is not set');

  const keyId = env.apnsKeyId.trim();
  const teamId = env.apnsTeamId.trim();
  if (!APNS_KEY_ID_RE.test(keyId)) {
    throw new NativePushConfigError('NERVE_APNS_KEY_ID must be the 10-character Key ID from the Apple Developer portal');
  }
  if (!APNS_KEY_ID_RE.test(teamId)) {
    throw new NativePushConfigError('NERVE_APNS_TEAM_ID must be the 10-character Apple Developer Team ID');
  }

  const bundleId = env.iosBundleId.trim();
  if (!bundleId || !APNS_TOPIC_RE.test(bundleId)) {
    throw new NativePushConfigError('NERVE_IOS_BUNDLE_ID must be the app bundle id, for example io.github.daggerhashimoto.nerve');
  }
  const topic = env.apnsTopic.trim() || `${bundleId}.voip`;
  if (!APNS_TOPIC_RE.test(topic)) {
    throw new NativePushConfigError('NERVE_APNS_TOPIC must look like <bundle id>.voip');
  }

  const privateKey = parseApnsKey(readFileText(env.apnsKeyFile, 'NERVE_APNS_KEY_FILE', readFile).replace(/\\n/g, '\n'));
  return {
    keyId,
    teamId,
    privateKey,
    topic,
    environment: parseApnsEnvironment(env.apnsEnvironment),
  };
}

/** Resolve the native push status from env settings. Never throws. */
export function resolveNativePushStatus(env: NativePushEnv, readFile: ReadFile = defaultReadFile): NativePushStatus {
  const raw = env.provider.trim().toLowerCase();
  if (!raw || raw === 'off' || raw === 'false' || raw === 'none') {
    return { enabled: false, reason: 'Native push is off. Set NERVE_NATIVE_PUSH=fcm, apns, or fcm,apns to turn it on.' };
  }

  const requested = [...new Set(raw.split(',').map((part) => part.trim()).filter(Boolean))];
  if (requested.length === 0) {
    return { enabled: false, reason: 'NERVE_NATIVE_PUSH names no provider. Use fcm, apns, or fcm,apns.' };
  }
  const unknown = requested.filter((part) => part !== 'fcm' && part !== 'apns');
  if (unknown.length > 0) {
    return {
      enabled: false,
      reason: `Unknown NERVE_NATIVE_PUSH provider "${unknown.join(', ')}". Supported: fcm, apns.`,
    };
  }

  try {
    const status: Extract<NativePushStatus, { enabled: true }> = { enabled: true, providers: requested as NativePushProviderName[] };
    if (requested.includes('fcm')) status.fcm = resolveFcm(env, readFile);
    if (requested.includes('apns')) status.apns = resolveApns(env, readFile);
    return status;
  } catch (err) {
    return { enabled: false, reason: `Native push is misconfigured: ${(err as Error).message}` };
  }
}
