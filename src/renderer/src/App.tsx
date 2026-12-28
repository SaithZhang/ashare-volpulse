import './styles/theme.css';
import { DetailView } from './detail/DetailView';
import { HudView } from './hud/HudView';
import { FusionPopupView } from './popup/FusionPopupView';

function resolveCurrentView(): 'hud' | 'detail' | 'fusion-popup' {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view');
  if (view === 'detail') return 'detail';
  if (view === 'fusion-popup') return 'fusion-popup';
  return 'hud';
}

export function App() {
  const view = resolveCurrentView();
  if (view === 'detail') return <DetailView />;
  if (view === 'fusion-popup') return <FusionPopupView />;
  return <HudView />;
}
