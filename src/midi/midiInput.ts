import { decodeMidi, type NoteBus } from '../core/events';

export interface MidiDeviceInfo {
  id: string;
  name: string;
}

export type MidiStatus =
  /** En attente de la réponse du navigateur (demande d'autorisation affichée). */
  | { kind: 'pending' }
  /** `insecure` : page ouverte par une adresse réseau en http, où Chrome coupe le MIDI. */
  | { kind: 'unsupported'; reason: 'browser' | 'insecure' }
  | { kind: 'denied'; message: string }
  | { kind: 'ready'; devices: MidiDeviceInfo[] };

/**
 * Connexion Web MIDI. Écoute l'entrée choisie, ou toutes les entrées si aucune n'est choisie,
 * et suit les branchements et débranchements à chaud.
 */
export class MidiInput {
  private access: MIDIAccess | null = null;
  private selectedId: string | null = null;
  private statusListeners = new Set<(s: MidiStatus) => void>();
  status: MidiStatus = { kind: 'pending' };

  constructor(private bus: NoteBus) {}

  async start(selectedId: string | null): Promise<MidiStatus> {
    this.selectedId = selectedId;
    if (!('requestMIDIAccess' in navigator)) {
      this.setStatus({ kind: 'unsupported', reason: window.isSecureContext ? 'browser' : 'insecure' });
      return this.status;
    }
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.access.onstatechange = (e) => {
        // Piano débranché en plein jeu : on relâche ses notes, sinon elles resteraient allumées.
        const port = (e as MIDIConnectionEvent).port;
        if (port?.type === 'input' && port.state === 'disconnected') {
          this.bus.emit({ type: 'allnotesoff', time: performance.now(), source: port.name ?? 'midi' });
        }
        this.bind();
      };
      this.bind();
    } catch (err) {
      this.setStatus({ kind: 'denied', message: err instanceof Error ? err.message : String(err) });
    }
    return this.status;
  }

  select(id: string | null): void {
    this.selectedId = id;
    this.bind();
  }

  onStatus(l: (s: MidiStatus) => void): () => void {
    this.statusListeners.add(l);
    l(this.status);
    return () => this.statusListeners.delete(l);
  }

  private bind(): void {
    if (!this.access) return;
    const devices: MidiDeviceInfo[] = [];
    this.access.inputs.forEach((input) => {
      if (input.state === 'connected') devices.push({ id: input.id, name: input.name ?? input.id });
    });
    // Entrée choisie débranchée : on écoute toutes les entrées plutôt que de rester sourd.
    const selectedPresent = this.selectedId !== null && devices.some((d) => d.id === this.selectedId);
    this.access.inputs.forEach((input) => {
      const listen = !selectedPresent || this.selectedId === input.id;
      input.onmidimessage = listen
        ? (msg: MIDIMessageEvent) => {
            if (!msg.data) return;
            const e = decodeMidi(msg.data, msg.timeStamp, input.name ?? 'midi');
            if (e) this.bus.emit(e);
          }
        : null;
    });
    this.setStatus({ kind: 'ready', devices });
  }

  private setStatus(s: MidiStatus): void {
    this.status = s;
    for (const l of this.statusListeners) l(s);
  }
}
