import { createStore } from 'zustand/vanilla';

import type { SocialImageAttachment } from '../images';

export type SubmitDraft = (content: string, image?: SocialImageAttachment) => Promise<void>;

interface Draft {
  content: string;
  image: SocialImageAttachment | null;
}

const emptyDraft = (): Draft => ({ content: '', image: null });

/** One store per comment input, shared across sheet openings for posts. */
export function createComposerDraft() {
  const store = createStore<{ draft: Draft; sending: Draft | null }>(() => ({ draft: emptyDraft(), sending: null }));
  let picker: AbortController | undefined;
  const reset = () => {
    picker?.abort();
    store.setState({ draft: emptyDraft(), sending: null });
  };

  return {
    store,
    reset,
    setContent: (content: string) => store.setState(({ draft }) => ({ draft: { ...draft, content } })),
    // Text edits leave the current photo selection valid. A replacement,
    // removal or draft reset (including an account switch) supersedes it.
    beginImagePick() {
      picker?.abort();
      picker = new AbortController();
      return picker;
    },
    setImage(image: SocialImageAttachment | null) {
      picker?.abort();
      store.setState(({ draft }) => ({ draft: { ...draft, image } }));
    },
    /** True only when the submitted revision was still open and can be dismissed. */
    async submit(send: SubmitDraft) {
      const { draft, sending } = store.getState();
      const content = draft.content.trim();
      if (sending || (!content && !draft.image)) return false;
      // The keyboard and send button can both fire before React renders again.
      store.setState({ sending: draft });
      try {
        await send(content, draft.image ?? undefined);
        // An edit or reset creates a different draft, even if its text is identical.
        if (store.getState().draft !== draft) return false;
        reset();
        return true;
      } catch (error) {
        if (store.getState().sending !== draft) return false;
        throw error;
      } finally {
        if (store.getState().sending === draft) store.setState({ sending: null });
      }
    },
  };
}
