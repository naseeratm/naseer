import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Silently recover if a client browser holds a stale index.html across a live deployment
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  const key = 'naseer_chunk_reload_ts';
  const now = Date.now();
  const last = Number(sessionStorage.getItem(key) || '0');
  if (!Number.isFinite(last) || now - last > 10000) {
    sessionStorage.setItem(key, String(now));
    window.location.reload();
  }
});

createRoot(document.getElementById('root')!).render(<App />);