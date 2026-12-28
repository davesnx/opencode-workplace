# Sample task: Restore scroll position

Plan: ../plans/sample-offline-reading.md
Status: In Progress

When a reader opens a long article and goes back to the feed, the article they just read should still be in view.

## Acceptance criteria

- [x] Save the first visible article ID before navigation.
- [x] Restore the article when the reader selects **Back**.
- [ ] Keep the same position when images finish loading.
- [ ] Fall back to the top if the article was removed.

## Reproduction

Scroll past the first ten articles, open an article with a large cover image, then select **Back** before the image loads.
