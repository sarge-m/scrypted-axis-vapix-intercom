import * as http from 'http';
import * as crypto from 'crypto';

const AUDIO_PATH = '/axis-cgi/audio/transmit.cgi';
const AUTH_PATH = '/axis-cgi/param.cgi?action=list&group=Audio';
const DEFAULT_TIMEOUT = 5000;

export interface AxisRequestOptions {
    signal?: AbortSignal;
    timeout?: number;
    contentLength?: number;
}

export interface AxisAudioConfiguration {
    receiverTimeout?: number;
    receiverBuffer?: number;
    duplexMode?: string;
    audioSupported?: boolean;
    audioOutputSupported?: boolean;
    g711DecoderSupported?: boolean;
    decoderFormats?: string[];
    capabilityWarning?: string;
}

export interface AxisCredentials {
    host: string;
    port: number;
    username: string;
    password: string;
}

function md5(value: string): string {
    return crypto.createHash('md5')
        .update(value)
        .digest('hex');
}

function quote(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function parseDigest(challenge: string) {
    const values: Record<string, string> = {};

    const digest = challenge.match(/Digest\s+(.+)/i);

    if (!digest)
        throw new Error('AXIS did not provide Digest authentication.');

    const regex = /(\w+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/g;

    for (const match of digest[1].matchAll(regex)) {
        values[match[1].toLowerCase()] =
            match[2] ?? match[3];
    }

    if (!values.realm || !values.nonce)
        throw new Error('Invalid AXIS Digest challenge.');

    return values;
}

function createAuthorization(
    credentials: AxisCredentials,
    challenge: string,
    method: string,
    path: string
): string {

    const values = parseDigest(challenge);

    const algorithm = values.algorithm || 'MD5';

    if (!['MD5', 'MD5-SESS'].includes(algorithm.toUpperCase()))
        throw new Error(
            `Unsupported Digest algorithm: ${algorithm}`
        );

    const qop = values.qop?.split(',')
        .map(v => v.trim());

    if (qop && !qop.includes('auth'))
        throw new Error('Unsupported Digest authentication mode.');

    const nc = '00000001';
    const cnonce = crypto.randomBytes(16).toString('hex');

    let ha1 = md5(
        `${credentials.username}:${values.realm}:${credentials.password}`
    );

    if (algorithm.toUpperCase() === 'MD5-SESS')
        ha1 = md5(`${ha1}:${values.nonce}:${cnonce}`);

    const ha2 = md5(`${method}:${path}`);

    const response = qop
        ? md5(`${ha1}:${values.nonce}:${nc}:${cnonce}:auth:${ha2}`)
        : md5(`${ha1}:${values.nonce}:${ha2}`);

    let authorization =
        `Digest username="${quote(credentials.username)}", ` +
        `realm="${quote(values.realm)}", ` +
        `nonce="${quote(values.nonce)}", ` +
        `uri="${quote(path)}", ` +
        `response="${response}", algorithm=${algorithm}`;

    if (qop)
        authorization +=
            `, qop=auth, nc=${nc}, cnonce="${cnonce}"`;
    else if (algorithm.toUpperCase() === 'MD5-SESS')
        authorization += `, cnonce="${cnonce}"`;

    if (values.opaque)
        authorization += `, opaque="${quote(values.opaque)}"`;

    return authorization;
}

function requestHeaders(
    credentials: AxisCredentials,
    method: string,
    path: string,
    headers: http.OutgoingHttpHeaders = {},
    options: AxisRequestOptions = {}
): Promise<{
    statusCode: number;
    headers: http.IncomingHttpHeaders;
    body: string;
}> {

    return new Promise((resolve, reject) => {

        const timeout =
            options.timeout ?? DEFAULT_TIMEOUT;

        let timer: NodeJS.Timeout;

        const request = http.request({
            hostname: credentials.host,
            port: credentials.port,
            method,
            path,
            agent: false,
            signal: options.signal,
            headers: {
                'Connection': 'close',
                ...headers
            }
        }, response => {

            const chunks: Buffer[] = [];
            let totalBytes = 0;

            response.on('data', chunk => {

                const buffer = Buffer.from(chunk);

                totalBytes += buffer.length;

                if (totalBytes > 256 * 1024) {
                    request.destroy(
                        new Error('AXIS response exceeded size limit.')
                    );
                    return;
                }

                chunks.push(buffer);
            });

            response.once('error', error => {
                clearTimeout(timer);
                reject(error);
            });

            response.once('aborted', () => {
                clearTimeout(timer);
                reject(
                    new Error('AXIS HTTP response was interrupted.')
                );
            });

            response.once('end', () => {

                clearTimeout(timer);

                resolve({
                    statusCode: response.statusCode || 0,
                    headers: response.headers,
                    body: Buffer.concat(chunks).toString('utf8')
                });
            });
        });

        timer = setTimeout(() => {
            request.destroy(
                new Error(`AXIS connection timed out after ${timeout}ms`)
            );
        }, timeout);

        request.on('error', error => {
            clearTimeout(timer);
            reject(error);
        });

        request.end();
    });
}

function validateStatus(status: number): void {

    if (status === 401)
        throw new Error(
            'HTTP 401 Authentication failed. ' +
            'Create a native AXIS VAPIX user with the same ' +
            'username and password configured in ONVIF.'
        );

    if (status === 403)
        throw new Error(
            'HTTP 403 Access denied. ' +
            'Verify AXIS VAPIX user permissions.'
        );

    if (status < 200 || status >= 300)
        throw new Error(`AXIS returned HTTP ${status}.`);
}

async function readAuthenticatedParameters(
    credentials: AxisCredentials,
    group: string,
    options: AxisRequestOptions
): Promise<Map<string, string>> {

    const path =
        '/axis-cgi/param.cgi?action=list&group=' +
        encodeURIComponent(group);

    const probe = await requestHeaders(
        credentials,
        'GET',
        path,
        {},
        options
    );

    const challenge = probe.headers['www-authenticate'];

    if (!challenge)
        throw new Error(
            `Expected AXIS Digest challenge; HTTP ${probe.statusCode}.`
        );

    const authorization = createAuthorization(
        credentials,
        challenge,
        'GET',
        path
    );

    const authenticated = await requestHeaders(
        credentials,
        'GET',
        path,
        { Authorization: authorization },
        options
    );

    validateStatus(authenticated.statusCode);

    const parameters = new Map<string, string>();

    for (const line of authenticated.body.split(/\r?\n/)) {

        const separator = line.indexOf('=');

        if (separator < 0)
            continue;

        parameters.set(
            line.slice(0, separator).trim().toLowerCase(),
            line.slice(separator + 1).trim()
        );
    }

    return parameters;
}

export async function verifyAxisAuthentication(
    credentials: AxisCredentials,
    options: AxisRequestOptions = {}
): Promise<AxisAudioConfiguration> {

    const audio = await readAuthenticatedParameters(
        credentials,
        'Audio',
        options
    );

    function readNumber(key: string): number | undefined {

        const value = audio.get(key.toLowerCase());

        if (value === undefined || value === '')
            return undefined;

        const number = Number(value);

        return Number.isFinite(number) && number >= 0
            ? number
            : undefined;
    }

    const configuration: AxisAudioConfiguration = {

        receiverTimeout:
            readNumber('root.Audio.ReceiverTimeout'),

        receiverBuffer:
            readNumber('root.Audio.ReceiverBuffer'),

        duplexMode:
            audio.get('root.audio.duplexmode')
    };

    try {

        const properties = await readAuthenticatedParameters(
            credentials,
            'Properties.Audio',
            options
        );

        const audioSupported =
            properties.get('root.properties.audio.audio')
                ?.toLowerCase();

        if (audioSupported === 'yes')
            configuration.audioSupported = true;
        else if (audioSupported === 'no')
            configuration.audioSupported = false;

        const decoderFormats =
            properties.get(
                'root.properties.audio.decoder.format'
            );

        if (decoderFormats?.trim()) {

            configuration.decoderFormats =
                decoderFormats
                    .split(/[\s,;]+/)
                    .map(value => value.trim().toLowerCase())
                    .filter(Boolean);

            configuration.g711DecoderSupported =
                configuration.decoderFormats.includes('g711');
        }

        const audioOutputs = Array.from(
            properties.entries()
        ).filter(([key]) =>
            /^root\.properties\.audio\.source\.a\d+\.output$/i
                .test(key)
        ).map(([, value]) => value.toLowerCase());

        if (audioOutputs.includes('yes'))
            configuration.audioOutputSupported = true;

        else if (
            audioOutputs.length > 0 &&
            audioOutputs.every(value => value === 'no')
        )
            configuration.audioOutputSupported = false;

        if (
            configuration.audioOutputSupported === undefined ||
            configuration.g711DecoderSupported === undefined
        ) {
            configuration.capabilityWarning =
                'Some audio capabilities were not advertised.';
        }

    } catch (error) {

        if (options.signal?.aborted)
            throw error;

        configuration.capabilityWarning =
            'Optional AXIS audio capability query failed.';
    }

    return configuration;
}

export async function createAxisAudioConnection(
    credentials: AxisCredentials,
    options: AxisRequestOptions = {}
): Promise<http.ClientRequest> {

    const probe = await requestHeaders(
        credentials,
        'POST',
        AUDIO_PATH,
        {
            'Content-Type': 'audio/basic',
            'Content-Length': '0'
        },
        options
    );

    const challenge = probe.headers['www-authenticate'];

    if (!challenge)
        throw new Error(
            `Audio authentication challenge unavailable: HTTP ${probe.statusCode}.`
        );

    const authorization = createAuthorization(
        credentials,
        challenge,
        'POST',
        AUDIO_PATH
    );

    return http.request({
        hostname: credentials.host,
        port: credentials.port,
        path: AUDIO_PATH,
        method: 'POST',
        agent: false,
        signal: options.signal,
        headers: {
            'Authorization': authorization,
            'Content-Type': 'audio/basic',
            'Content-Length': String(
                options.contentLength ?? 999999999
            ),
            'Connection': 'close'
        }
    });
}
