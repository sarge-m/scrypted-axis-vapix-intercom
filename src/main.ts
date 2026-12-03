import sdk, {
    ScryptedDeviceBase,
    ScryptedDeviceType,
    ScryptedInterface,
    MixinProvider,
    Intercom,
    MediaObject,
    ScryptedMimeTypes,
    FFmpegInput,
    Settings,
    Setting,
    SettingValue
} from '@scrypted/sdk';

import { spawn, ChildProcess } from 'child_process';
import { ClientRequest } from 'http';
import { isIP } from 'net';
import { randomUUID, createHash } from 'crypto';
import { performance } from 'perf_hooks';

import {
    AxisCredentials,
    AxisAudioConfiguration,
    createAxisAudioConnection,
    verifyAxisAuthentication
} from './axis-intercom';


interface TalkbackSession {
    id: string;
    controller: AbortController;
    started: number;
    authenticationMs: number;
    firstAudioMs?: number;
    maximumAudioGapMs: number;
    backpressureEvents: number;
    axisConfiguration?: AxisAudioConfiguration;
    bytes: number;
    lastAudio: number;
    ffmpeg?: ChildProcess;
    request?: ClientRequest;
    timer?: NodeJS.Timeout;
    connectionTimer?: NodeJS.Timeout;
    closed: boolean;
}

class AxisIntercomMixin implements Intercom, Settings {

    private audioConfigurationCache?: {
        fingerprint: string;
        expiresAt: number;
        configuration: AxisAudioConfiguration;
    };

    private lastDetectedConfiguration?: AxisAudioConfiguration;
    private lastCapabilityCheck?: number;
    private lastCapabilityFingerprint?: string;

    private speakerTestController?: AbortController;

    private capabilityText(value?: boolean): string {

        if (value === true)
            return 'Supported';

        if (value === false)
            return 'Not supported';

        return 'Unknown';
    }

    private invalidateAudioCache(): void {
        this.audioConfigurationCache = undefined;
    }

    private async getAudioConfiguration(
        credentials: AxisCredentials,
        options: {
            signal?: AbortSignal;
            timeout?: number;
        },
        forceRefresh = false
    ): Promise<AxisAudioConfiguration> {

        if (options.signal?.aborted)
            throw new Error('Configuration request cancelled.');

        const fingerprint = createHash('sha256')
            .update(JSON.stringify([
                credentials.host,
                credentials.port,
                credentials.username,
                credentials.password
            ]))
            .digest('hex');

        if (
            this.lastCapabilityFingerprint &&
            this.lastCapabilityFingerprint !== fingerprint
        ) {
            this.lastDetectedConfiguration = undefined;
            this.lastCapabilityCheck = undefined;
            this.lastCapabilityFingerprint = undefined;
        }

        const cached = this.audioConfigurationCache;

        if (
            !forceRefresh &&
            cached &&
            cached.fingerprint === fingerprint &&
            performance.now() < cached.expiresAt
        ) {

            this.debug(
                'Using cached AXIS audio configuration.'
            );

            return cached.configuration;
        }

        this.invalidateAudioCache();

        const configuration =
            await verifyAxisAuthentication(
                credentials,
                options
            );

        if (options.signal?.aborted)
            throw new Error('Configuration request cancelled.');

        this.lastDetectedConfiguration = configuration;
        this.lastCapabilityCheck = Date.now();
        this.lastCapabilityFingerprint = fingerprint;

        this.audioConfigurationCache = {
            fingerprint,
            expiresAt: performance.now() + 60000,
            configuration
        };

        this.debug(
            'AXIS audio configuration cached for 60 seconds.'
        );

        return configuration;
    }

    private logAudioCapabilities(
        configuration: AxisAudioConfiguration
    ): void {

        this.info(
            `Audio output: ` +
            this.capabilityText(
                configuration.audioOutputSupported
            )
        );

        this.info(
            `G.711 decoder: ` +
            this.capabilityText(
                configuration.g711DecoderSupported
            )
        );

        this.info(
            `Supported decoders: ` +
            (
                configuration.decoderFormats?.join(', ') ||
                'Unknown'
            )
        );

        if (configuration.capabilityWarning)
            this.warn(configuration.capabilityWarning);

        if (
            configuration.audioSupported === false ||
            configuration.audioOutputSupported === false ||
            configuration.g711DecoderSupported === false
        ) {
            this.warn(
                'AXIS reported a potentially incompatible ' +
                'audio capability. Verify speaker playback.'
            );
        }
    }


    private readonly storage: Storage;

    private readonly maximumDurationChoices = [
        '30 seconds',
        '1 minute',
        '2 minutes',
        '5 minutes',
        '10 minutes',
        '15 minutes',
        '30 minutes'
    ];

    private readonly maximumDurationValues: Record<string, number> = {
        '30 seconds': 30,
        '1 minute': 60,
        '2 minutes': 120,
        '5 minutes': 300,
        '10 minutes': 600,
        '15 minutes': 900,
        '30 minutes': 1800
    };

    private readonly internalDefaults: Record<string, number> = {
        authenticationTimeout: 5,
        startupTimeout: 10,
        inactivityTimeout: 3,
        connectionTimeout: 5
    };

    private readonly settingsDefinitions = {
        authenticationTimeout: {
            default: 5,
            min: 1,
            max: 30
        },
        startupTimeout: {
            default: 10,
            min: 3,
            max: 60
        },
        audioGain: {
            default: 0,
            min: -20,
            max: 20
        },
        inactivityTimeout: {
            default: 3,
            min: 1,
            max: 60
        },
        maximumDuration: {
            default: 300,
            min: 15,
            max: 1800
        },
        connectionTimeout: {
            default: 5,
            min: 1,
            max: 30
        }
    };

    private numberSetting(
        key: keyof typeof this.settingsDefinitions
    ): number {

        if (
            Object.prototype.hasOwnProperty.call(
                this.internalDefaults,
                key
            )
        ) {
            return this.internalDefaults[key];
        }

        const definition = this.settingsDefinitions[key];
        const stored = this.storage.getItem(key);

        if (stored === null || stored === '')
            return definition.default;

        const value = Number(stored);

        if (!Number.isFinite(value) ||
            value < definition.min ||
            value > definition.max)
            return definition.default;

        if (
            key === 'maximumDuration' &&
            !Object.values(
                this.maximumDurationValues
            ).includes(value)
        ) {
            return 300;
        }

        return value;
    }

    private get maximumDurationLabel(): string {

        const duration =
            this.numberSetting('maximumDuration');

        return Object.keys(
            this.maximumDurationValues
        ).find(
            label =>
                this.maximumDurationValues[label] === duration
        ) || '5 minutes';
    }

    private get debugEnabled(): boolean {
        return this.storage.getItem('debugLogging') === 'true';
    }

    private debug(message: string): void {
        if (this.debugEnabled)
            this.info(`DEBUG: ${message}`);
    }

    async getSettings(): Promise<Setting[]> {

        const inherited = await this.camera.getSettings();

        const configuration =
            this.lastDetectedConfiguration;

        const settings: Setting[] = [
            {
                key: 'axisVapix.testConnection',
                title: 'Test VAPIX Connection',
                description:
                    'Verify inherited ONVIF credentials and detect AXIS audio capabilities. Results appear in the plugin console.',
                type: 'button',
                value: ''
            },
            {
                key: 'axisVapix.testSpeaker',
                title: 'Test Speaker',
                description:
                    'Play a short, low-amplitude test tone through the camera speaker.',
                type: 'button',
                value: ''
            },
            {
                key: 'axisVapix.detectedAudioOutput',
                title: 'Detected Audio Output',
                description:
                    'Last detected speaker capability. Run Test VAPIX Connection to refresh.',
                readonly: true,
                value: this.capabilityText(
                    configuration?.audioOutputSupported
                )
            },
            {
                key: 'axisVapix.detectedDecoders',
                title: 'Supported Audio Decoders',
                readonly: true,
                value:
                    configuration?.decoderFormats?.join(', ') ||
                    'Unknown'
            },
            {
                key: 'axisVapix.audioGain',
                title: 'Talkback Audio Gain (dB)',
                description:
                    'Adjust talkback playback volume from -20 to +20 dB. Default: 0 dB.',
                type: 'number',
                value: this.numberSetting('audioGain')
            },
            {
                key: 'axisVapix.maximumDuration',
                title: 'Maximum Talkback Duration',
                description:
                    'Automatically close an active talkback session after the selected duration. Default: 5 minutes.',
                choices: this.maximumDurationChoices,
                value: this.maximumDurationLabel
            },
            {
                key: 'axisVapix.debugLogging',
                title: 'Diagnostic Logging',
                description:
                    'Enable additional troubleshooting information in the plugin console.',
                type: 'boolean',
                value: this.debugEnabled
            }
        ];

        return [
            ...inherited,
            ...settings.map(setting => ({
                ...setting,
                group: 'AXIS VAPIX Intercom'
            }))
        ];
    }

    async putSetting(
        key: string,
        value: SettingValue
    ): Promise<void> {

        if (!key.startsWith('axisVapix.')) {
            this.invalidateAudioCache();

            this.lastDetectedConfiguration = undefined;
            this.lastCapabilityCheck = undefined;
            this.lastCapabilityFingerprint = undefined;

            await this.camera.putSetting(key, value);
            return;
        }

        const localKey = key.slice('axisVapix.'.length);

        if (localKey === 'testSpeaker') {

            await this.testSpeaker();
            return;

        } else if (localKey === 'testConnection') {

            await this.testConnection();
            return;

        } else if (localKey === 'maximumDuration') {

            const label = String(value);

            const duration =
                this.maximumDurationValues[label];

            if (!Number.isFinite(duration))
                throw new Error(
                    'Invalid maximum talkback duration.'
                );

            this.storage.setItem(
                'maximumDuration',
                String(duration)
            );

        } else if (localKey === 'debugLogging') {

            this.storage.setItem(
                localKey,
                String(value === true || value === 'true')
            );

        } else {

            if (localKey !== 'audioGain')
                throw new Error(
                    'Unknown or non-adjustable AXIS setting.'
                );

            const definition =
                this.settingsDefinitions.audioGain;

            if (!definition)
                throw new Error('Unknown AXIS setting.');

            const numeric = Number(value);

            if (!Number.isFinite(numeric) ||
                numeric < definition.min ||
                numeric > definition.max) {

                throw new Error(
                    `Value must be between ` +
                    `${definition.min} and ${definition.max}.`
                );
            }

            this.storage.setItem(
                localKey,
                String(numeric)
            );
        }

        this.info(`Configuration updated: ${localKey}`);

        await sdk.deviceManager.onMixinEvent(
            this.cameraId,
            this,
            ScryptedInterface.Settings,
            undefined
        );
    }


    private session?: TalkbackSession;

    constructor(
        private plugin: AxisIntercomPlugin,
        private camera: Settings,
        private cameraName: string,
        private cameraId: string
    ) {
        this.storage =
            sdk.deviceManager.getMixinStorage(cameraId);
    }

    private logPrefix(
        session = this.session
    ): string {

        return session
            ? `[${this.cameraName}][${session.id}]`
            : `[${this.cameraName}]`;
    }

    private info(message: string) {
        this.plugin.console.log(
            `${this.logPrefix()} ${message}`
        );
    }

    private warn(message: string) {
        this.plugin.console.warn(
            `${this.logPrefix()} WARNING: ${message}`
        );
    }

    private error(message: string) {
        this.plugin.console.error(
            `${this.logPrefix()} ERROR: ${message}`
        );
    }

    private generateSpeakerTestTone(): Buffer {

        const sampleRate = 8000;
        const frequency = 440;
        const durationSeconds = 1;
        const amplitude = 1200;

        const samples =
            sampleRate * durationSeconds;

        const output = Buffer.alloc(samples);

        function encodeMuLaw(sample: number): number {

            const sign = sample < 0 ? 0x80 : 0;

            let magnitude = Math.min(
                Math.abs(sample),
                32635
            ) + 132;

            let exponent = 7;
            let mask = 0x4000;

            while (
                exponent > 0 &&
                (magnitude & mask) === 0
            ) {
                exponent--;
                mask >>= 1;
            }

            const mantissa =
                (magnitude >> (exponent + 3)) & 0x0f;

            return ~(sign | (exponent << 4) | mantissa)
                & 0xff;
        }

        for (let i = 0; i < samples; i++) {

            // Fade in/out over 20 ms to reduce clicking.

            const envelope = Math.min(
                1,
                i / 160,
                (samples - 1 - i) / 160
            );

            const sample = Math.round(
                Math.sin(
                    2 * Math.PI * frequency * i / sampleRate
                ) * amplitude * envelope
            );

            output[i] = encodeMuLaw(sample);
        }

        return output;
    }

    private async testSpeaker(): Promise<void> {

        if (this.session || this.speakerTestController)
            throw new Error(
                'Stop the active talkback or speaker test first.'
            );

        const controller = new AbortController();

        this.speakerTestController = controller;

        let request: ClientRequest | undefined;

        const timeoutMs =
            this.numberSetting(
                'authenticationTimeout'
            ) * 1000;

        const deadline = setTimeout(
            () => controller.abort(),
            timeoutMs * 4 + 10000
        );

        this.info(
            'Starting speaker test: 440 Hz, 2 seconds, low amplitude.'
        );

        try {

            const credentials =
                await this.getCameraCredentials();

            const configuration =
                await this.getAudioConfiguration(
                    credentials,
                    {
                        signal: controller.signal,
                        timeout: timeoutMs
                    }
                );

            this.logAudioCapabilities(configuration);

            const tone = this.generateSpeakerTestTone();

            request = await createAxisAudioConnection(
                credentials,
                {
                    signal: controller.signal,
                    timeout: timeoutMs,
                    contentLength: 999999999
                }
            );

            const audioRequest = request;

            // Repeat the existing one-second tone.
            const testAudio = Buffer.concat([tone, tone]);

            let bytesSubmitted = 0;
            let intentionalClose = false;

            const sleep = (
                ms: number
            ): Promise<void> => new Promise(
                resolve => setTimeout(resolve, ms)
            );

            const connectionFailure =
                new Promise<never>((_, reject) => {

                    audioRequest.once('error', error => {
                        if (!intentionalClose)
                            reject(error);
                    });

                    audioRequest.once('response', response => {

                        const status =
                            response.statusCode || 0;

                        response.resume();

                        if (!intentionalClose) {
                            reject(
                                new Error(
                                    `Unexpected HTTP ${status}; ` +
                                    `bytesSubmitted=${bytesSubmitted}/${testAudio.length}.`
                                )
                            );
                        }
                    });

                    audioRequest.once('close', () => {

                        if (!intentionalClose) {
                            reject(
                                new Error(
                                    `AXIS closed speaker connection early; ` +
                                    `bytesSubmitted=${bytesSubmitted}/${testAudio.length}.`
                                )
                            );
                        }
                    });
                });

            void connectionFailure.catch(() => {});

            audioRequest.flushHeaders();

            this.debug(
                'Speaker test using live talkback HTTP transport.'
            );

            const checkConnection = () => {

                if (controller.signal.aborted)
                    throw new Error(
                        'Speaker test cancelled.'
                    );

                if (audioRequest.destroyed)
                    throw new Error(
                        'Speaker test connection is closed.'
                    );
            };

            const writeFrame = (
                frame: Buffer
            ): Promise<void> => {

                checkConnection();

                return new Promise<void>(
                    (resolve, reject) => {

                        audioRequest.write(
                            frame,
                            error => {

                                if (error) {
                                    reject(error);
                                    return;
                                }

                                resolve();
                            }
                        );
                    }
                );
            };

            // Stream G.711 audio in real time.

            for (
                let offset = 0;
                offset < testAudio.length;
                offset += 160
            ) {

                checkConnection();

                const frame = testAudio.subarray(
                    offset,
                    offset + 160
                );

                await Promise.race([
                    writeFrame(frame),
                    connectionFailure
                ]);

                bytesSubmitted += frame.length;

                await Promise.race([
                    sleep(20),
                    connectionFailure
                ]);
            }

            // Allow the AXIS playback buffer to drain.
            // Continue streaming silence during this period.

            const silenceFrame =
                Buffer.alloc(160, 0xff);

            for (let i = 0; i < 15; i++) {

                await Promise.race([
                    writeFrame(silenceFrame),
                    connectionFailure
                ]);

                await Promise.race([
                    sleep(20),
                    connectionFailure
                ]);
            }

            checkConnection();

            // Close deliberately, matching live talkback
            // rather than waiting for an HTTP response.

            intentionalClose = true;

            audioRequest.destroy();

            this.info(
                `Speaker test transmission completed: ` +
                `${bytesSubmitted} tone bytes submitted; ` +
                `300 ms playback buffer allowance.`
            );

            this.info(
                'Speaker test connection intentionally closed.'
            );

            this.info(
                'Confirm that the two-second test tone was audible.'
            );

        } catch (error) {

            this.invalidateAudioCache();

            if (controller.signal.aborted) {

                this.warn(
                    'Speaker test cancelled or timed out.'
                );

            } else {

                this.error(
                    `Speaker test failed: ` +
                    (
                        error instanceof Error
                            ? error.message
                            : String(error)
                    )
                );
            }

            throw error;

        } finally {

            clearTimeout(deadline);

            request?.destroy();

            if (this.speakerTestController === controller)
                this.speakerTestController = undefined;

            controller.abort();
        }
    }

    private async testConnection(): Promise<void> {

        this.info('Starting VAPIX connection diagnostic.');

        const started = performance.now();

        try {

            const credentials =
                await this.getCameraCredentials();

            this.info('ONVIF credentials retrieved.');

            const configuration =
                await this.getAudioConfiguration(
                    credentials,
                    {
                        timeout:
                            this.numberSetting(
                                'authenticationTimeout'
                            ) * 1000
                    },
                    true
                );

            this.info('VAPIX authentication successful.');

            this.info(
                `Receiver timeout: ` +
                `${configuration.receiverTimeout === undefined ? 'unknown' : configuration.receiverTimeout + 'ms'}`
            );

            this.info(
                `Receiver buffer: ` +
                `${configuration.receiverBuffer === undefined ? 'unknown' : configuration.receiverBuffer + 'ms'}`
            );

            this.info(
                `Duplex mode: ` +
                `${configuration.duplexMode ?? 'unknown'}`
            );

            this.logAudioCapabilities(configuration);

            this.info(
                `VAPIX diagnostic passed in ` +
                `${(performance.now() - started).toFixed(0)}ms.`
            );

            this.info(
                'Authentication verified. ' +
                'Use Test Speaker to verify audible playback.'
            );

            await sdk.deviceManager.onMixinEvent(
                this.cameraId,
                this,
                ScryptedInterface.Settings,
                undefined
            );

        } catch (error) {

            const message =
                error instanceof Error
                    ? error.message
                    : String(error);

            this.error(
                `VAPIX diagnostic failed: ${message}`
            );

            throw error;
        }
    }

    private async getCameraCredentials():
        Promise<AxisCredentials> {

        const settings = await this.camera.getSettings();

        const get = (key: string) =>
            settings.find(s => s.key === key)?.value;

        const host = String(get('ip') || '').trim();
        const username = String(get('username') || '');
        const password = String(get('password') || '');
        const port = Number(get('httpPort') || 80);

        if (!host || !username || !password)
            throw new Error(
                'Unable to inherit ONVIF camera credentials.'
            );

        if (!isIP(host) &&
            !/^[a-zA-Z0-9.-]+$/.test(host))
            throw new Error('Invalid camera hostname.');

        if (!Number.isInteger(port) ||
            port < 1 || port > 65535)
            throw new Error('Invalid camera HTTP port.');

        return { host, username, password, port };
    }

    private isCurrent(session: TalkbackSession): boolean {
        return this.session === session && !session.closed;
    }

    async startIntercom(media: MediaObject): Promise<void> {

        if (this.speakerTestController)
            throw new Error(
                'A speaker test is currently running.'
            );

        if (this.session && !this.session.closed) {

            this.warn(
                'Talkback request rejected: another session is active.'
            );

            throw new Error(
                'AXIS speaker is busy.'
            );
        }

        const session: TalkbackSession = {
            id: randomUUID().slice(0, 8),
            controller: new AbortController(),
            authenticationMs: 0,
            maximumAudioGapMs: 0,
            backpressureEvents: 0,
            started: performance.now(),
            bytes: 0,
            lastAudio: performance.now(),
            closed: false
        };

        this.session = session;

        const authenticationTimeoutMs =
            this.numberSetting(
                'authenticationTimeout'
            ) * 1000;

        const startupTimeoutMs =
            this.numberSetting(
                'startupTimeout'
            ) * 1000;

        const audioGain =
            this.numberSetting('audioGain');

        const inactivityTimeoutMs =
            this.numberSetting('inactivityTimeout') * 1000;

        const maximumSessionMs =
            this.numberSetting('maximumDuration') * 1000;

        const connectionTimeoutMs =
            this.numberSetting('connectionTimeout') * 1000;

        this.debug(
            `Configuration: gain=${audioGain}dB; ` +
            `inactivity=${inactivityTimeoutMs}ms; ` +
            `maximumSession=${maximumSessionMs}ms; ` +
            `connectionTimeout=${connectionTimeoutMs}ms.`
        );

        try {

            const credentials =
                await this.getCameraCredentials();

            if (!this.isCurrent(session))
                return;

            this.info(
                `Connecting to ${credentials.host}:${credentials.port}`
            );

            const authenticationStarted = performance.now();

            session.axisConfiguration =
                await this.getAudioConfiguration(
                    credentials,
                    {
                        signal: session.controller.signal,
                        timeout: authenticationTimeoutMs
                    }
                );

            session.authenticationMs =
                performance.now() - authenticationStarted;

            if (!this.isCurrent(session))
                return;

            this.info(
                `VAPIX preflight configuration ready ` +
                `(${session.authenticationMs.toFixed(0)}ms).`
            );

            const configuration = session.axisConfiguration;

            if (this.debugEnabled)
                this.logAudioCapabilities(configuration);

            if (
                configuration.receiverTimeout === undefined ||
                configuration.receiverBuffer === undefined ||
                configuration.duplexMode === undefined
            ) {
                this.warn(
                    'One or more AXIS audio parameters could not be read. ' +
                    'HTTP 408 classification may be limited.'
                );
            }

            this.info(
                `AXIS audio configuration: ` +
                `receiverTimeout=${configuration.receiverTimeout === undefined ? 'unknown' : configuration.receiverTimeout + 'ms'}; ` +
                `receiverBuffer=${configuration.receiverBuffer === undefined ? 'unknown' : configuration.receiverBuffer + 'ms'}; ` +
                `duplexMode=${configuration.duplexMode ?? 'unknown'}.`
            );

            if (
                configuration.duplexMode &&
                configuration.duplexMode.toLowerCase() !== 'full'
            ) {
                this.warn(
                    `Camera duplex mode is ${configuration.duplexMode}. ` +
                    `Full-duplex audio is recommended for simultaneous ` +
                    `microphone and speaker operation.`
                );
            }

            const buffer = await sdk.mediaManager
                .convertMediaObjectToBuffer(
                    media,
                    ScryptedMimeTypes.FFmpegInput
                );

            const input: FFmpegInput =
                JSON.parse(buffer.toString());

            const ffmpegPath =
                await sdk.mediaManager.getFFmpegPath();

            if (!this.isCurrent(session))
                return;

            const request =
                await createAxisAudioConnection(
                    credentials,
                    {
                        signal: session.controller.signal,
                        timeout: authenticationTimeoutMs
                    }
                );

            if (!this.isCurrent(session)) {
                request.destroy();
                return;
            }

            session.request = request;

            request.on('response', response => {

                response.resume();

                if (!this.isCurrent(session))
                    return;

                const status = response.statusCode || 0;

                if (status === 401) {

                    this.invalidateAudioCache();

                    this.error(
                        'HTTP 401: AXIS rejected VAPIX credentials. ' +
                        'Verify matching ONVIF and native AXIS users.'
                    );

                    this.closeSession(session, 'Authentication failed');

                } else if (status === 403) {

                    this.invalidateAudioCache();

                    this.error(
                        'HTTP 403: Insufficient permissions ' +
                        'for speaker playback.'
                    );

                    this.closeSession(session, 'Access denied');

                } else if (status === 408) {

                    const idleMs =
                        performance.now() - session.lastAudio;

                    const receiverTimeout =
                        session.axisConfiguration?.receiverTimeout;

                    const threshold =
                        receiverTimeout !== undefined &&
                        receiverTimeout > 0
                            ? receiverTimeout * 0.9
                            : undefined;

                    if (
                        session.bytes > 0 &&
                        threshold !== undefined &&
                        idleMs >= threshold
                    ) {

                        this.info(
                            `AXIS closed inactive audio session ` +
                            `(HTTP 408; idle=${idleMs.toFixed(0)}ms; ` +
                            `receiverTimeout=${receiverTimeout}ms).`
                        );

                        this.closeSession(
                            session,
                            'AXIS receiver inactivity'
                        );

                    } else {

                        this.warn(
                            `Unexpected HTTP 408 from AXIS; ` +
                            `idle=${idleMs.toFixed(0)}ms; ` +
                            `receiverTimeout=${receiverTimeout ?? 'unknown'}ms; ` +
                            `audioBytes=${session.bytes}.`
                        );

                        this.closeSession(
                            session,
                            'Unexpected AXIS request timeout'
                        );
                    }

                } else if (status >= 200 && status < 300) {

                    this.info(`VAPIX HTTP ${status}: request accepted.`);

                } else {

                    this.error(`VAPIX returned HTTP ${status}.`);

                    this.closeSession(session, 'HTTP failure');
                }
            });

            request.on('error', error => {

                if (!this.isCurrent(session))
                    return;

                this.error(
                    `VAPIX connection failed: ${error.message}`
                );

                this.closeSession(session, 'Connection failure');
            });

            request.on('close', () => {

                if (this.isCurrent(session))
                    this.closeSession(session, 'HTTP connection closed');
            });

            session.connectionTimer = setTimeout(() => {

                if (this.isCurrent(session)) {

                    this.error('AXIS connection timed out.');

                    this.closeSession(session, 'Connection timeout');
                }
            }, connectionTimeoutMs);

            request.on('socket', socket => {

                const connected = () => {
                    clearTimeout(session.connectionTimer);
                };

                if (socket.connecting)
                    socket.once('connect', connected);
                else
                    connected();
            });

            const inputArguments = [...input.inputArguments];

            if (!inputArguments.includes('-rtsp_transport') &&
                inputArguments.some(a => a.startsWith('rtsp://'))) {

                inputArguments.unshift(
                    '-rtsp_transport', 'tcp'
                );
            }

            const ffmpeg = spawn(ffmpegPath, [
                '-hide_banner',
                '-nostdin',
                '-nostats',
                '-loglevel', 'error',
                ...inputArguments,
                '-vn',
                '-sn',
                '-dn',
                '-ar', '8000',
                '-ac', '1',
                ...(audioGain !== 0
                    ? ['-af', `volume=${audioGain}dB`]
                    : []),
                '-c:a', 'pcm_mulaw',
                '-flush_packets', '1',
                '-f', 'mulaw',
                'pipe:1'
            ], {
                stdio: ['ignore', 'pipe', 'pipe']
            });

            session.ffmpeg = ffmpeg;
            session.lastAudio = performance.now();

            ffmpeg.stdout.on('data', data => {

                if (!this.isCurrent(session))
                    return;

                const now = performance.now();

                if (session.bytes === 0) {

                    session.firstAudioMs =
                        now - session.started;

                    this.info(
                        `First audio received: G.711, 8 kHz, mono; ` +
                        `startup=${session.firstAudioMs.toFixed(0)}ms.`
                    );

                } else {

                    session.maximumAudioGapMs = Math.max(
                        session.maximumAudioGapMs,
                        now - session.lastAudio
                    );
                }

                session.bytes += data.length;
                session.lastAudio = now;
            });

            ffmpeg.stdout.once('end', () => {

                if (!this.isCurrent(session))
                    return;

                this.info('Microphone output stream ended.');

                this.closeSession(
                    session,
                    'Microphone stream ended'
                );
            });

            ffmpeg.stdout.once('error', error => {

                if (!this.isCurrent(session))
                    return;

                this.error(
                    `Microphone output stream error: ${error.message}`
                );

                this.closeSession(
                    session,
                    'Microphone stream failure'
                );
            });

            ffmpeg.stdout.once('close', () => {

                if (!this.isCurrent(session))
                    return;

                this.closeSession(
                    session,
                    'Microphone output stream closed'
                );
            });

            ffmpeg.stdout.on('pause', () => {

                if (!this.isCurrent(session))
                    return;

                if (request.writableNeedDrain)
                    session.backpressureEvents++;
            });

            ffmpeg.stderr.on('data', data => {

                if (!this.isCurrent(session))
                    return;

                const message = data.toString()
                    .replace(
                        /(?:https?|rtsp):\/\/[^\s]+/gi,
                        '[media-url]'
                    )
                    .trim();

                if (message)
                    this.error(`FFmpeg: ${message}`);
            });

            ffmpeg.on('error', error => {

                if (!this.isCurrent(session))
                    return;

                this.error(`FFmpeg failed: ${error.message}`);

                this.closeSession(session, 'FFmpeg error');
            });

            ffmpeg.on('exit', (code, signal) => {

                if (!this.isCurrent(session))
                    return;

                this.warn(
                    `FFmpeg exited: code=${code}, signal=${signal}`
                );

                this.closeSession(session, 'Media stream ended');
            });

            session.timer = setInterval(() => {

                if (!this.isCurrent(session))
                    return;

                const now = performance.now();

                if (now - session.started > maximumSessionMs) {

                    this.warn('Maximum talkback duration reached.');

                    this.closeSession(session, 'Session limit');

                } else if (
                    now - session.lastAudio >
                        (
                            session.bytes === 0
                                ? startupTimeoutMs
                                : inactivityTimeoutMs
                        )
                ) {

                    if (session.bytes > 0) {
                        this.info(
                            `Microphone stream inactive for ` +
                            `${startupTimeoutMs / 1000} seconds.`
                        );
                    } else {
                        this.warn(
                            `No initial microphone audio received within ` +
                            `${inactivityTimeoutMs / 1000} seconds.`
                        );
                    }

                    this.closeSession(session, 'Microphone audio ended or became inactive');
                }

            }, 250);

            request.flushHeaders();

            ffmpeg.stdout.pipe(request, {
                end: false
            });



            this.info('Talkback session started.');

        } catch (error) {

            if (!this.isCurrent(session))
                return;

            this.error(
                error instanceof Error
                    ? error.message
                    : String(error)
            );

            this.invalidateAudioCache();

            this.closeSession(session, 'Startup failure');

            throw error;
        }
    }

    private closeSession(
        session: TalkbackSession,
        reason: string
    ): void {

        if (session.closed)
            return;

        session.closed = true;

        if (this.session === session)
            this.session = undefined;

        clearInterval(session.timer);
        clearTimeout(session.connectionTimer);

        session.controller.abort();

        session.ffmpeg?.stdout?.unpipe();

        const ffmpeg = session.ffmpeg;

        if (ffmpeg && ffmpeg.exitCode === null) {

            ffmpeg.kill('SIGTERM');

            const killTimer = setTimeout(() => {

                if (ffmpeg.exitCode === null &&
                    ffmpeg.signalCode === null)
                    ffmpeg.kill('SIGKILL');

            }, 2000);

            killTimer.unref();

            ffmpeg.once('close', () => {
                clearTimeout(killTimer);
            });
        }

        session.request?.destroy();

        const duration =
            (performance.now() - session.started) / 1000;

        const audioDuration =
            session.bytes / 8000;

        this.plugin.console.log(
            `${this.logPrefix(session)} Talkback stopped: ${reason}; ` +
            `session=${duration.toFixed(1)}s; ` +
            `audioProduced=${audioDuration.toFixed(1)}s; ` +
            `audioBytes=${session.bytes}; ` +
            `authentication=${session.authenticationMs.toFixed(0)}ms; ` +
            `firstAudio=${session.firstAudioMs?.toFixed(0) ?? 'n/a'}ms; ` +
            `maxAudioGap=${session.maximumAudioGapMs.toFixed(0)}ms; ` +
            `backpressureEvents=${session.backpressureEvents}.`
        );
    }

    async stopIntercom(): Promise<void> {

        if (this.speakerTestController)
            this.speakerTestController.abort();

        if (!this.session) {

            this.debug(
                'Client requested intercom stop; no active session.'
            );

            return;
        }

        this.info('Client requested intercom stop.');

        this.closeSession(
            this.session,
            'Client stopped talkback'
        );
    }
}

class AxisIntercomPlugin extends ScryptedDeviceBase
    implements MixinProvider {

    constructor(nativeId?: string) {

        super(nativeId);

        this.console.log(
            'AXIS VAPIX Intercom initialized.'
        );
    }

    async getReadmeMarkdown(): Promise<string> {
        return `
# AXIS VAPIX Intercom

Native two-way audio for compatible AXIS cameras and
door stations using the VAPIX audio API.

Designed for devices without ONVIF RTSP audio
backchannel support.

## Configuration Requirements

This extension automatically inherits the IP address,
HTTP port, username and password from the existing
ONVIF camera configuration in Scrypted.

Older AXIS devices may maintain separate ONVIF and
native VAPIX user accounts.

**The same username and password must exist in both
account databases.**

1. Log in to the AXIS web interface.
2. Navigate to Setup > System Options > Security > Users.
3. Create a native AXIS user matching the ONVIF credentials.
4. Assign Operator permissions or the minimum permissions
   required for native audio transmission.
5. Enable AXIS VAPIX Intercom on the camera in Scrypted.
6. Run Test VAPIX Connection.
7. Run Test Speaker to verify audible playback.

No separate credentials are configured in this plugin.

## Camera Settings

- **Test VAPIX Connection:** Verify authentication and
  detect native audio capabilities.
- **Test Speaker:** Play a short test tone through the
  camera speaker.
- **Detected Audio Output:** Last detected speaker capability.
- **Supported Audio Decoders:** Audio decoder formats
  advertised by the camera.
- **Talkback Audio Gain:** Adjust playback volume between
  -20 and +20 dB.
- **Maximum Talkback Duration:** Select a session limit
  between 30 seconds and 30 minutes.
- **Diagnostic Logging:** Enable additional troubleshooting
  information.

The default maximum talkback duration is five minutes.

Changes to audio gain and maximum duration take effect
on the next talkback session.

## Automatic Session Management

The plugin automatically manages authentication,
connection timeouts, audio inactivity, session
cancellation and resource cleanup.

AXIS receiver configuration is detected automatically.
No camera timeout modifications are required.

Audio configuration is cached in memory for up to
60 seconds per camera. Displayed capabilities remain
visible after the temporary cache expires, until
configuration changes or the plugin restarts.

Each new audio connection performs HTTP Digest
authentication.

## Troubleshooting

- **HTTP 401:** Verify that matching native VAPIX and
  ONVIF accounts exist.
- **HTTP 403:** Verify user permissions for audio playback.
- **HTTP 408:** May indicate that the AXIS audio receiver
  closed an inactive connection. Consult the session log.
- **No sound:** Run Test Speaker and verify camera output
  configuration.
- **Connection timeout:** Verify network connectivity
  and the inherited camera HTTP port.

The diagnostic console provides receiver timeout,
receiver buffer, duplex mode, audio capabilities,
authentication timing and session statistics.

A successful HTTP speaker test does not guarantee
audible playback. Confirm the tone at the camera.

## Compatibility

Tested with AXIS A8105-E and Apple Home.

Other AXIS devices supporting VAPIX audio transmission
may also be compatible.

## Security

Audio is transmitted over HTTP using Digest
authentication. The audio itself is not encrypted.

Use this extension on a trusted camera network.

Credentials are inherited automatically and are not
intentionally written to diagnostic logs.

## Technical Details

- Native AXIS VAPIX HTTP audio transmission.
- G.711 mu-law, 8000 Hz, mono, 64 kbps.
- Independent intercom sessions per camera.
- Automatic credential inheritance.
- Dynamic audio capability detection.
- Temporary configuration caching.
- Cancellable HTTP requests.
- Automatic resource cleanup.
- Configurable maximum talkback duration.
- Session statistics and diagnostic logging.
`;
    }

    async canMixin(
        type: ScryptedDeviceType,
        interfaces: string[]
    ) {

        const supportedType =
            type === ScryptedDeviceType.Camera ||
            type === ScryptedDeviceType.Doorbell;

        if (supportedType &&
            interfaces.includes(ScryptedInterface.VideoCamera) &&
            interfaces.includes(ScryptedInterface.Settings)) {

            return [
                ScryptedInterface.Intercom,
                ScryptedInterface.Settings
            ];
        }

        return null;
    }

    async getMixin(
        mixinDevice: any,
        mixinDeviceInterfaces: ScryptedInterface[],
        mixinDeviceState: any
    ) {

        const id = await mixinDeviceState.id;

        const device = id
            ? sdk.systemManager.getDeviceById(id)
            : undefined;

        const name = device?.name || 'AXIS Camera';

        const manufacturer = device?.info?.manufacturer;

        if (manufacturer &&
            !/axis/i.test(manufacturer)) {

            throw new Error(
                `Unsupported camera manufacturer: ${manufacturer}`
            );
        }

        this.console.log(
            `[${name}] AXIS intercom extension enabled.`
        );

        return new AxisIntercomMixin(
            this,
            mixinDevice as Settings,
            name,
            id
        );
    }

    async releaseMixin(
        id: string,
        mixinDevice: any
    ) {

        await mixinDevice.stopIntercom();
    }
}

export default AxisIntercomPlugin;
