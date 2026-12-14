import { initRouting } from './modules/routing/index';
import initShortcuts from './modules/shortcuts';
import { initJsonDiffEnhancer } from './modules/jsonDiffEnhancer';
import './style.css';

window.addEventListener('load', () => {
  console.log('%cstarting snow helper...', 'font-size: 2em; color: red;');
  const rove = initRouting();
  initShortcuts();
  initJsonDiffEnhancer();
  GM_registerMenuCommand('Toggle main panel', () => rove.toggle());
});
