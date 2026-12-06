import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyTheme, loadTheme, applyTextSize, loadTextSize } from './theme';
import './global.css';

applyTheme(loadTheme());
applyTextSize(loadTextSize());
const root = document.getElementById('root');
if (!root) throw new Error('Relay is missing its app root.');
createRoot(root).render(<App />);
