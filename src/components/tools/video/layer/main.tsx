// Entry of the video editor's editing layer: a transparent window laid over the video (see
// src-tauri/src/vedit/ovl.rs). It loads only the layer, so it opens quickly and stays small.
import { render } from 'solid-js/web';
import './layer.css';
import { Layer } from './Layer';

document.addEventListener('contextmenu', (e) => e.preventDefault());
render(() => <Layer />, document.getElementById('root')!);
