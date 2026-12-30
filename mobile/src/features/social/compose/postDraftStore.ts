import { useAuthStore } from '@/features/auth/auth-store';
import { createComposerDraft, type SubmitDraft } from './composerDraft';

let submitHandler: SubmitDraft | null = null;

/**
 * The post draft (web: state in the parent `PostComposer`). It survives
 * closing the sheet and resets only after a successful publish.
 */
export const postDraftActions = {
  ...createComposerDraft(),
  /** The trigger's `onSubmit`, registered when it opens the sheet. */
  setSubmitHandler: (handler: SubmitDraft) => {
    submitHandler = handler;
  },
  getSubmitHandler: () => submitHandler,
};

// A draft belongs to the account that wrote it: drop it on sign-out or an account switch.
useAuthStore.subscribe((state, previous) => {
  if (state.user?.id === previous.user?.id) return;
  postDraftActions.reset();
  submitHandler = null;
});
