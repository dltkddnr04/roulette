import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { loadBox2D } from './box2dModule';
import { ParticipantStartPage } from './components/ParticipantStartPage';
import { initializeLocale, translate } from './localization';
import { isRenderScale, type RenderScale } from './options';
import type { Roulette } from './roulette';
import {
  createRoomJoinUrl,
  createRoomPlaybackUrl,
  getRoomCodeFromLocation,
  getStoredGuestSession,
} from './sharedRoomClient';
import { readLocalStorage } from './utils/storage';

const RENDER_SCALE_STORAGE_KEY = 'mbr_render_scale';

declare global {
  interface Window {
    /** Public console/manual-control compatibility for the application instance. */
    roulette?: Roulette;
  }
}

function readRenderScale(): RenderScale {
  const value = Number(readLocalStorage(RENDER_SCALE_STORAGE_KEY));
  return isRenderScale(value) ? value : 0.5;
}

function isParticipantJoinRoute(): boolean {
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
  return pathname === '/join';
}

async function bootstrapRoulette(root: HTMLElement): Promise<void> {
  // Start the engine download alongside the UI and game chunks. The join
  // route never calls this function and needs no physics resources.
  const [{ App }, { Roulette }] = await Promise.all([import('./app'), import('./roulette'), loadBox2D()]);
  const roulette = new Roulette(readRenderScale());
  window.roulette = roulette;
  try {
    await roulette.ready;
    const view = createRoot(root);
    view.render(createElement(App, { roulette }));
    const onHide = (event: PageTransitionEvent) => {
      // The back-forward cache restores this exact React tree and world.
      if (event.persisted) return;
      window.removeEventListener('pagehide', onHide);
      view.unmount();
      roulette.dispose();
      if (window.roulette === roulette) delete window.roulette;
    };
    window.addEventListener('pagehide', onHide);
  } catch (error) {
    roulette.dispose();
    if (window.roulette === roulette) delete window.roulette;
    throw error;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initializeLocale();
  const root = document.getElementById('root');
  if (!root) throw new Error('Application root not found');

  const roomCode = getRoomCodeFromLocation();
  if (isParticipantJoinRoute()) {
    if (roomCode && getStoredGuestSession(roomCode)) {
      window.location.replace(createRoomPlaybackUrl(roomCode));
      return;
    }
    createRoot(root).render(createElement(ParticipantStartPage));
    return;
  }

  if (roomCode && !getStoredGuestSession(roomCode)) {
    window.location.replace(createRoomJoinUrl(roomCode));
    return;
  }

  const loading = window.setTimeout(() => {
    root.className = 'bootstrap-status';
    root.setAttribute('role', 'status');
    root.textContent = translate('Loading roulette…');
  }, 300);
  void bootstrapRoulette(root)
    .then(() => {
      root.removeAttribute('role');
      root.removeAttribute('class');
    })
    .catch((error) => {
      console.error('Roulette initialization failed', error);
      root.className = 'bootstrap-status';
      root.setAttribute('role', 'alert');
      root.textContent = translate('The roulette could not load. Reload the page to try again.');
    })
    .finally(() => window.clearTimeout(loading));
});
