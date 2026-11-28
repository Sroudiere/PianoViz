import { NoteBus } from './core/events';
import { KeyboardModel, noteNameFr } from './core/keyboardModel';
import { activeProfile, defaultCorners, loadSettings, sanitize, saveSettings, type Settings } from './config/settings';
import { applyStageTransform } from './calibration/stageTransform';
import { CornerEditor } from './calibration/cornerEditor';
import { MidiInput } from './midi/midiInput';
import { VirtualKeyboard } from './midi/virtualKeyboard';
import { DemoPlayer, PreviewLoop } from './midi/demoPlayer';
import { Renderer } from './visuals/renderer';
import { SetupScreen } from './ui/setup';
import { installTooltips } from './ui/tooltip';

const $ = (id: string) => document.getElementById(id) as HTMLElement;

async function main(): Promise<void> {
  let settings: Settings = loadSettings();
  const bus = new NoteBus();

  const buildModel = () => new KeyboardModel(settings.keyboard.lowest, settings.keyboard.highest);
  const renderer = new Renderer(buildModel(), settings.style);
  renderer.maxParticles = settings.performance.maxParticles;
  await renderer.init($('canvas-host'), bus);

  const stage = $('stage');
  const compensation = $('compensation');
  const applyTransform = () => applyStageTransform(stage, compensation, activeProfile(settings));
  applyTransform();
  window.addEventListener('resize', applyTransform);

  let saveTimer = 0;
  const save = () => {
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => saveSettings(settings), 300);
  };

  // --- Sources de notes ---
  const midi = new MidiInput(bus);
  new VirtualKeyboard(bus);
  const demo = new DemoPlayer(bus);

  // --- Aperçu de l'onglet Visuels : faux piano d'une octave en boucle, ou une note seule immobile ---
  const previewBus = new NoteBus();
  const LOOP_RANGE: [number, number] = [60, 72];
  const SINGLE_RANGE: [number, number] = [60, 67];
  const SINGLE_NOTE = 64;
  const preview = new Renderer(new KeyboardModel(...LOOP_RANGE), settings.style, { pianoHeight: 0.22 });
  const previewLoop = new PreviewLoop(previewBus);
  let previewReady: Promise<void> | null = null;
  let previewOn = false;
  const applyPreviewMode = () => {
    const single = setup.editor.mode === 'single';
    previewLoop.stop();
    preview.setModel(new KeyboardModel(...(single ? SINGLE_RANGE : LOOP_RANGE)));
    preview.setStatic(single ? SINGLE_NOTE : null);
    if (!single && previewOn) previewLoop.start();
  };
  const setPreview = async (on: boolean) => {
    previewOn = on;
    if (on) {
      if (!previewReady) {
        previewReady = preview.init(setup.editor.previewHost, previewBus);
        setup.editor.attach(preview);
      }
      await previewReady;
      // L'onglet a pu changer pendant le premier chargement de l'aperçu.
      if (!previewOn) return;
      preview.maxParticles = settings.performance.maxParticles;
      preview.setRunning(true);
      applyPreviewMode();
    } else if (previewReady) {
      previewLoop.stop();
      preview.setRunning(false);
    }
  };

  // --- Écran de réglage (F2) ---
  installTooltips();
  let learning: number[] | null = null;
  let patternBeforeSetup = false;
  const setup: SetupScreen = new SetupScreen(() => settings, {
    settingsChanged: (kind) => {
      if (kind === 'keyboard') renderer.setModel(buildModel());
      if (kind === 'profile') applyTransform();
      if (kind === 'visual') {
        renderer.setStyle(settings.style);
        preview.setStyle(settings.style);
        renderer.maxParticles = preview.maxParticles = settings.performance.maxParticles;
      }
      if (kind === 'midi') midi.select(settings.midiInputId);
      corners.render();
      save();
    },
    previewModeChanged: () => {
      if (previewOn) applyPreviewMode();
    },
    tabChanged: (tab) => {
      corners.setActive(tab === 'position');
      renderer.showPattern(tab === 'position' ? true : patternBeforeSetup);
      if (tab !== 'position') renderer.highlight(null);
      void setPreview(tab === 'visuels');
      // Les onglets Visuels et Entrée MIDI couvrent toute l'image : inutile de la calculer derrière.
      renderer.setRunning(tab !== 'visuels' && tab !== 'entree');
    },
    startLearn: () => {
      learning = [];
      setup.setLearning('Joue la plus grave…');
    },
    resetCorners: () => {
      activeProfile(settings).corners = defaultCorners();
      applyTransform();
      corners.render();
      save();
    },
    togglePattern: () => renderer.showPattern(!renderer.patternVisible),
    toggleDemo: () => {
      if (demo.running) demo.stop();
      else demo.start();
      return demo.running;
    },
    toggleFullscreen,
    exportSettings: () => {
      const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `pianoviz-${settings.activeProfile.replace(/\W+/g, '-').toLowerCase()}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    },
    importSettings: async (file) => {
      try {
        settings = sanitize(JSON.parse(await file.text()));
        renderer.setModel(buildModel());
        renderer.setStyle(settings.style);
        preview.setStyle(settings.style);
        applyTransform();
        midi.select(settings.midiInputId);
        setup.refresh();
        setup.editor.resetHistory();
        corners.render();
        saveSettings(settings);
        hint('Réglages importés');
      } catch {
        hint('Fichier de réglages illisible');
      }
    },
  });

  const corners = new CornerEditor(setup.cornerLayer, () => activeProfile(settings), () => {
    applyTransform();
    save();
  });
  corners.onSelect = (i) => setup.setSelectedCorner(i);

  const openSetup = () => {
    if (setup.isOpen) return;
    patternBeforeSetup = renderer.patternVisible;
    setup.open('position');
  };
  const closeSetup = () => {
    if (!setup.isOpen) return;
    setup.close();
  };

  midi.onStatus((st) => setup.setMidiStatus(st));
  void midi.start(settings.midiInputId);

  renderer.onNote = (e) => {
    if (e.type !== 'noteon') return;
    setup.setActivity(`${noteNameFr(e.note)} (MIDI ${e.note}) · vélocité ${Math.round(e.velocity * 127)} · ${e.source}`);
    if (learning) {
      learning.push(e.note);
      if (learning.length === 1) setup.setLearning('Joue la plus aiguë…');
      else {
        const lo = Math.min(...learning);
        const hi = Math.max(...learning);
        learning = null;
        setup.setLearning(null);
        if (hi > lo) {
          Object.assign(settings.keyboard, { lowest: lo, highest: hi });
          renderer.setModel(buildModel());
          setup.refresh();
          save();
          hint(`Clavier : ${noteNameFr(lo)} – ${noteNameFr(hi)}, ${hi - lo + 1} touches`);
        }
      }
    }
    // Sur la mire du positionnement, la touche jouée s'allume : pratique pour vérifier l'alignement.
    if (setup.isOpen && setup.currentTab === 'position') renderer.highlight(e.note);
  };

  // --- Raccourcis ---
  function toggleFullscreen(): void {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen();
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F2') {
      e.preventDefault();
      if (setup.isOpen) closeSetup();
      else openSetup();
    } else if (e.key === 'Escape' && setup.isOpen) {
      e.preventDefault();
      closeSetup();
    } else if (e.key === 'F3') {
      e.preventDefault();
      renderer.showPattern(!renderer.patternVisible);
    } else if (e.key === 'F4') {
      e.preventDefault();
      setup.setDemo(demo.running ? (demo.stop(), false) : (demo.start(), true));
    } else if (e.key === 'F8') {
      e.preventDefault();
      toggleFullscreen();
    }
  });

  // Le curseur disparaît après 2 s d'immobilité hors réglages, pour ne pas le projeter sur le mur
  // (y compris au démarrage, si la souris ne bouge jamais).
  let cursorTimer = 0;
  const armCursor = () => {
    document.body.classList.remove('hide-cursor');
    window.clearTimeout(cursorTimer);
    cursorTimer = window.setTimeout(() => !setup.isOpen && document.body.classList.add('hide-cursor'), 2000);
  };
  window.addEventListener('pointermove', armCursor);
  armCursor();

  // On joue au piano sans toucher la souris : empêcher l'écran (et le projecteur) de se mettre en veille.
  keepScreenAwake();

  hint('F2 : réglages · F4 : démo', 6000);
}

/** Verrou anti-veille de l'écran, repris quand la page redevient visible (le navigateur le relâche sinon). */
function keepScreenAwake(): void {
  if (!('wakeLock' in navigator)) return;
  const request = () => {
    if (document.visibilityState === 'visible') navigator.wakeLock.request('screen').catch(() => undefined);
  };
  document.addEventListener('visibilitychange', request);
  request();
}

let hintTimer = 0;
function hint(text: string, ms = 2500): void {
  const el = $('hint');
  el.textContent = text;
  el.classList.add('show');
  window.clearTimeout(hintTimer);
  hintTimer = window.setTimeout(() => el.classList.remove('show'), ms);
}

main().catch((err) => {
  console.error(err);
  document.body.innerHTML = `<p style="color:#fff;font:16px system-ui;padding:2em">Erreur au démarrage : ${String(err)}</p>`;
});
