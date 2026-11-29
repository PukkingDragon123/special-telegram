import { defineModule } from '../../game/contracts';
import type { Game } from '../../game/game';
import { QteRunner } from './runner';

/* ============================================================================================
 * MODULE `qte` — quick-time events (tap / mash / hold key prompts with slow motion), local per peer.
 * Public hub: (game as any).qte = QteRunner  → qte.run(spec): Promise<boolean>, qte.active, qte.cancel()
 * Used by the intro (pushing the old man's cart, freezing when he stirs, sneaking past, the handshake,
 * snatching the pork back from the dog). Multiplayer: the host asks one player (intro:qte event) and that
 * peer answers with an intent; this module only shows and judges the prompt.
 * ========================================================================================== */

let qte: QteRunner | null = null;

export default defineModule({
  id: 'qte',
  init(game: Game) {
    qte = new QteRunner(game);
    (game as any).qte = qte;
    game.events.on('world:exit', () => qte?.cancel());
  },
  frame() {
    qte?.tick();
  },
});
