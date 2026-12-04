/**
 * Whether the editor is the top window: false while a dialog (Copy settings
 * to photos, the close question, a confirm) is open over it. The editor's
 * parts that listen on the window for keys ask it first, as the editor's own
 * key handler does, so a key pressed in a dialog stays the dialog's.
 */
import { createContext } from 'react';

export const EditorIsTop = createContext<() => boolean>(() => true);
