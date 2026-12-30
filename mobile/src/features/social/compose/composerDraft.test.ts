import { describe, expect, it, vi } from 'vitest';

import { createComposerDraft, type SubmitDraft } from './composerDraft';

const image = { uri: 'file:///photo.jpg', width: 120, height: 80, sizeBytes: 2400 };

describe('Social post and comment drafts', () => {
  it('sends once when return and the button fire together and ignores a late tap on the cleared draft', async () => {
    const composer = createComposerDraft();
    composer.setContent('  Komentarz  ');
    const send = vi.fn<SubmitDraft>().mockResolvedValue(undefined);

    const keyboard = composer.submit(send);
    const button = composer.submit(send);
    expect(await Promise.all([keyboard, button])).toEqual([true, false]);
    expect(await composer.submit(send)).toBe(false);
    expect(send.mock.calls).toEqual([['Komentarz', undefined]]);
    expect(composer.store.getState().draft).toEqual({ content: '', image: null });
  });

  it('keeps the original text and photo on failure and unlocks an explicit retry', async () => {
    const composer = createComposerDraft();
    composer.setContent('  Próba  ');
    composer.setImage(image);
    const send = vi.fn<SubmitDraft>().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);

    await expect(composer.submit(send)).rejects.toThrow('offline');
    expect(composer.store.getState().draft).toEqual({ content: '  Próba  ', image });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await composer.submit(send)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('Próba', image);
    expect(composer.store.getState().draft).toEqual({ content: '', image: null });
  });

  it('leaves a newer revision open even when the text matches the published post again', async () => {
    const composer = createComposerDraft();
    composer.setContent('Gol');
    const first = composer.submit(async () => {});
    composer.setContent('Gol!');
    composer.setContent('Gol');

    expect(await first).toBe(false);
    expect(composer.store.getState().draft.content).toBe('Gol');
    expect(composer.store.getState().sending).toBeNull();
  });

  it('keeps a photo selected while the text-only comment was being saved', async () => {
    const composer = createComposerDraft();
    composer.setContent('Zdjęcie');
    const send = vi.fn<SubmitDraft>().mockResolvedValue(undefined);
    const first = composer.submit(send);
    composer.setImage(image);

    expect(await first).toBe(false);
    expect(send.mock.calls).toEqual([['Zdjęcie', undefined]]);
    expect(composer.store.getState().draft).toEqual({ content: 'Zdjęcie', image });
  });

  it('does not clear or unlock a new submission when a previous one settles after reset', async () => {
    const composer = createComposerDraft();
    composer.setImage(image);
    const first = composer.submit(async () => {});
    composer.reset();
    composer.setImage(image);
    const upload = Promise.withResolvers<void>();
    const send = vi.fn<SubmitDraft>().mockReturnValue(upload.promise);
    const second = composer.submit(send);

    expect(await first).toBe(false);
    expect(composer.store.getState().draft.image).toBe(image);
    const duplicate = composer.submit(send);
    upload.resolve();
    expect(await Promise.all([second, duplicate])).toEqual([true, false]);
    expect(send.mock.calls).toEqual([['', image]]);
  });
});
