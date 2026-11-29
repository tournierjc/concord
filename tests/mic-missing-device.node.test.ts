/**
 * tests/mic-missing-device.node.test.ts — « Requested device not found » ne tue plus la voix
 *
 * LE DÉFAUT (rapporté par JC le 2026-11-29, capture d'écran à l'appui) : le salon affichait
 * « La voix n'a pas pu démarrer — getUserMedia audio a échoué : Requested device not found »,
 * et le participant restait sans voix, alors que le poste avait d'autres micros. La cause est
 * dans la forme de la contrainte, pas dans le matériel : `buildMicrophoneConstraints` porte le
 * périphérique choisi en CHAÎNE NUE, et la spec DOM lit une chaîne nue comme `{ exact: … }`.
 * Un `audio.inputDeviceId` enregistré qui n'existe plus (casque débranché, identifiant périmé)
 * faisait donc lever `NotFoundError` au PREMIER essai — et rien d'autre n'était essayé : ni le
 * micro du système, ni un second essai après rebranchement.
 *
 * CE QUE CE FICHIER FIXE (mesuré sur doubles, sans Chromium) :
 *   1. `isMissingDeviceError` : `NotFoundError`/`OverconstrainedError` = périphérique absent ;
 *      refus de permission (`NotAllowedError`) et matériel occupé (`NotReadableError`) ne le
 *      sont PAS — ceux-là s'annoncent, ils ne se replient pas ;
 *   2. `systemDefaultMicrophone` : seul `deviceId` disparaît, les autres facettes survivent ;
 *   3. le plan média rouvre UNE fois sans `deviceId` et démarre (voix vivante, pas
 *      `unavailable`), en traçant le nom du périphérique disparu ;
 *   4. `replaceMicrophone` (changement de micro en salon) suit la même loi ;
 *   5. si le repli échoue aussi, l'erreur NOMME les deux faits — le micro choisi a disparu et
 *      le système n'a rien ouvert — au lieu de rendre un code DOM brut ;
 *   6. le bouton « Tester le micro » se replie comme la session : il ne reproche plus au poste
 *      une panne qui n'est qu'un réglage périmé.
 *
 * Lancer : npx tsx --test tests/mic-missing-device.node.test.ts
 */

import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  isMissingDeviceError,
  systemDefaultMicrophone,
  type MicrophoneConstraints,
} from '../src/engine/rtc/media-config.ts';
import { createMediaPlane } from '../src/engine/rtc/media-plane.ts';
import { NO_TIMERS } from '../src/engine/timers.ts';
import { micCheckSnapshot, startMicCheck, stopMicCheck, type MicCheckPort } from '../src/renderer/mic-check.ts';
import { defaultSettings } from '../src/shell/settings-schema.ts';
import {
  FakeAudioContext,
  FakeMediaStream,
  FakeTrack,
  installFakeDom,
  type FakeDom,
} from './fake-rtc.ts';
import { createVoiceFilterChain, type FilterStreamLike, type VoiceFilterChain } from '../src/renderer/voice-filter.ts';
import type { VoiceFilterId } from '../src/engine/rtc/voice-filters.ts';
import type { RendererBeat } from '../src/renderer/browser-beat.ts';

/** L'erreur réelle de Chromium quand le périphérique demandé n'existe pas. */
function notFound(): Error {
  return new DOMException('Requested device not found', 'NotFoundError');
}

/** Refus de permission : ne doit JAMAIS déclencher de repli (on n'ouvre pas un micro refusé). */
function notAllowed(): Error {
  return new DOMException('Permission denied', 'NotAllowedError');
}

const DEVICE = 'mic-casque-usb-42';

/** Contraintes de capture du cas rapporté : un périphérique choisi, les autres facettes réglées. */
const CHOSEN: MicrophoneConstraints = {
  channelCount: 1,
  deviceId: DEVICE,
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: false,
  gain: 1.4,
};

/** Facette `deviceId` d'un appel `getUserMedia` noté par le faux DOM, sans cast. */
function deviceIdOf(call: Record<string, unknown> | undefined): unknown {
  const audio = call === undefined ? undefined : call['audio'];
  return typeof audio === 'object' && audio !== null ? Reflect.get(audio, 'deviceId') : undefined;
}

let dom: FakeDom | null = null;

/**
 * Le test du micro construit son analyseur sur un `MediaStream` : comme
 * `tests/mic-check.node.test.ts`, on pose la doublure de flux le temps du fichier (le contexte
 * de mesure refuse un objet maison quand le global n'est pas celui du harnais).
 */
const savedMediaStream = Object.getOwnPropertyDescriptor(globalThis, 'MediaStream');
before(() => {
  Object.defineProperty(globalThis, 'MediaStream', { value: FakeMediaStream, configurable: true, writable: true });
});
after(() => {
  if (savedMediaStream === undefined) Reflect.deleteProperty(globalThis, 'MediaStream');
  else Object.defineProperty(globalThis, 'MediaStream', savedMediaStream);
});

afterEach(() => {
  dom?.restore();
  dom = null;
  stopMicCheck();
});

/* -------------------------------------------- 1. les primitives pures ---- */

describe('isMissingDeviceError — quelles erreurs du navigateur veulent dire « ce micro n’existe pas »', () => {
  it('NotFoundError (« Requested device not found », le cas rapporté) et OverconstrainedError', () => {
    assert.equal(isMissingDeviceError(notFound()), true);
    assert.equal(isMissingDeviceError(new DOMException('x', 'OverconstrainedError')), true);
    // Un objet nu porteur du nom suffit : Chromium ne garantit pas `instanceof DOMException`.
    assert.equal(isMissingDeviceError({ name: 'NotFoundError' }), true);
  });

  it('refus, matériel occupé, inconnu : jamais un repli', () => {
    assert.equal(isMissingDeviceError(notAllowed()), false);
    assert.equal(isMissingDeviceError(new DOMException('busy', 'NotReadableError')), false);
    assert.equal(isMissingDeviceError(new Error('boum')), false);
    assert.equal(isMissingDeviceError(null), false);
    assert.equal(isMissingDeviceError(undefined), false);
    assert.equal(isMissingDeviceError('NotFoundError'), false);
  });
});

describe('systemDefaultMicrophone — le repli n’emporte que le périphérique', () => {
  it('deviceId disparaît, toutes les autres facettes survivent', () => {
    assert.deepEqual(systemDefaultMicrophone(CHOSEN), {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
      gain: 1.4,
    });
  });

  it('sans périphérique choisi : les contraintes traversent inchangées', () => {
    const constraints: MicrophoneConstraints = { channelCount: 1, noiseSuppression: true };
    assert.deepEqual(systemDefaultMicrophone(constraints), constraints);
  });
});

/* ------------------------------- 2. le plan média : la voix démarre ---- */

describe('plan média — un micro enregistré introuvable ne tue plus la session', () => {
  it('premier essai NotFoundError : second essai SANS deviceId, micro ouvert, une trace', async () => {
    dom = installFakeDom();
    const warnings = dom.warnings;
    const attempts = dom.gumCalls;
    // Le cas réel : le navigateur refuse l'identifiant périmé, et accepte le défaut système.
    dom.setGumFailure((_constraints, call) => (call === 1 ? notFound() : null));
    const plane = createMediaPlane({ localId: 'a', timers: NO_TIMERS, microConstraints: CHOSEN });

    await plane.startMicrophone();

    assert.equal(attempts.length, 2, 'deux essais : le périphérique choisi, puis le système');
    assert.equal(deviceIdOf(attempts[0]), DEVICE, 'le premier essai demande bien le micro choisi');
    assert.equal(deviceIdOf(attempts[1]), undefined, 'le repli ne demande AUCUN périphérique');
    assert.equal(dom.micTracks.length, 1, 'une piste ouverte, sur le deuxième essai');
    // Les autres réglages suivent le repli : seul le périphérique est retiré.
    const fallbackAudio = attempts[1]?.['audio'];
    assert.deepEqual(
      typeof fallbackAudio === 'object' && fallbackAudio !== null ? Reflect.get(fallbackAudio, 'noiseSuppression') : undefined,
      { ideal: false },
    );
    assert.ok(
      warnings.some((line) => line.includes(DEVICE) && line.includes('repli')),
      `la trace nomme le périphérique disparu et le repli (reçu : ${warnings.join(' | ')})`,
    );
    // La voix est VIVANTE : l'émission passe, la piste est celle du repli.
    plane.setTransmitting(true);
    assert.equal(dom.micTrack().enabled, true, 'le micro du système émet');
    plane.close();
  });

  it('aucun micro demandé et rien à ouvrir : le message dit « aucun micro du système »', async () => {
    dom = installFakeDom();
    dom.setGumFailure(() => notFound());
    const plane = createMediaPlane({ localId: 'a', timers: NO_TIMERS });

    await assert.rejects(plane.startMicrophone(), /aucun micro trouvé sur ce système \(Requested device not found\)/);
    assert.equal(dom.gumCalls.length, 1, 'sans périphérique choisi, aucun second essai');
    plane.close();
  });

  it('refus de permission : AUCUN repli, l’erreur remonte telle quelle', async () => {
    dom = installFakeDom();
    const attempts = dom.gumCalls;
    dom.setGumFailure(() => notAllowed());
    const plane = createMediaPlane({ localId: 'a', timers: NO_TIMERS, microConstraints: CHOSEN });

    await assert.rejects(plane.startMicrophone(), /getUserMedia audio a échoué : Permission denied/);
    assert.equal(attempts.length, 1, 'un refus ne se contourne pas par un second essai');
    plane.close();
  });

  it('repli impossible : l’erreur nomme le micro disparu ET l’échec système', async () => {
    dom = installFakeDom();
    // Aucun micro du tout sur le poste : les deux essais échouent.
    dom.setGumFailure(() => notFound());
    const plane = createMediaPlane({ localId: 'a', timers: NO_TIMERS, microConstraints: CHOSEN });

    await assert.rejects(plane.startMicrophone(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /n'est plus branché/);
      assert.ok(error.message.includes(DEVICE), 'le message nomme le périphérique enregistré');
      assert.match(error.message, /Requested device not found/);
      return true;
    });
    plane.close();
  });

  it('changement de micro en vol : le repli s’applique aussi, l’ancienne piste est libérée', async () => {
    dom = installFakeDom();
    const attempts = dom.gumCalls;
    const plane = createMediaPlane({ localId: 'a', timers: NO_TIMERS });
    await plane.startMicrophone();
    const first = dom.micTrack();
    // Le casque est débranché APRÈS le début du salon.
    dom.setGumFailure((_constraints, call) => (call === 2 ? notFound() : null));

    await plane.replaceMicrophone(CHOSEN);

    assert.equal(attempts.length, 3, 'un essai pour le micro choisi, un pour le système');
    assert.equal(deviceIdOf(attempts[2]), undefined);
    assert.equal(first.stopped, true, 'l’ancienne piste est bien arrêtée');
    assert.equal(dom.micTracks.length, 2, 'une piste neuve, sur le repli');
    plane.close();
  });
});

/* ------------------------- 3. le bouton « Tester le micro » : même loi ---- */

class Chain implements VoiceFilterChain {
  public current: VoiceFilterId;
  public readonly track: MediaStreamTrack;
  public constructor(track: MediaStreamTrack) {
    this.current = 'none';
    this.track = track;
  }
  public applyFilter(id: VoiceFilterId): MediaStreamTrack {
    this.current = id;
    return this.track;
  }
  public setSendOpen(): void {}
  public replaceInput(): void {}
  public close(): void {}
}

interface MicCheckRig {
  readonly port: MicCheckPort;
  readonly attempts: MediaStreamConstraints[];
}

function micCheckRig(failure: (call: number) => Error | null): MicCheckRig {
  const attempts: MediaStreamConstraints[] = [];
  const port: MicCheckPort = {
    getUserMedia: async (constraints) => {
      attempts.push(constraints);
      const error = failure(attempts.length);
      if (error !== null) throw error;
      return new FakeMediaStream([new FakeTrack('micro')]) as unknown as MediaStream;
    },
    createAudioContext: () => new FakeAudioContext() as unknown as import('../src/renderer/voice-filter.ts').FilterAudioContext,
    buildChain: (_context, _stream: FilterStreamLike, initial: VoiceFilterId) =>
      new Chain(new FakeTrack('filtré') as unknown as MediaStreamTrack),
    makeBeat: () => ({ repeat: () => null, cancel: () => undefined, now: () => 0 }) as unknown as RendererBeat,
    speakers: { play: () => undefined, silence: () => undefined },
  };
  return { port, attempts };
}

describe('test du micro — le bouton se replie comme la session', () => {
  it('micro enregistré introuvable : le test écoute le micro du système au lieu d’échouer', async () => {
    const settings = defaultSettings();
    settings.audio.inputDeviceId = DEVICE;
    settings.audio.voiceFilter = 'none';
    const rig = micCheckRig((call) => (call === 1 ? notFound() : null));

    await startMicCheck(settings, rig.port);

    assert.equal(rig.attempts.length, 2);
    assert.equal(deviceIdOf(rig.attempts[0] as unknown as Record<string, unknown>), DEVICE);
    assert.equal(deviceIdOf(rig.attempts[1] as unknown as Record<string, unknown>), undefined);
    assert.equal(micCheckSnapshot().status, 'listening', 'le test mesure au lieu de refuser le poste');
  });

  it('refus de permission : l’erreur reste affichée, pas de second essai', async () => {
    const settings = defaultSettings();
    settings.audio.inputDeviceId = DEVICE;
    const rig = micCheckRig(() => notAllowed());

    await startMicCheck(settings, rig.port);

    assert.equal(rig.attempts.length, 1);
    assert.equal(micCheckSnapshot().status, 'error');
    assert.match(micCheckSnapshot().error ?? '', /Permission denied/);
  });
});
