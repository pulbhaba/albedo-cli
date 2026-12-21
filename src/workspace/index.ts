export * from "./types.js";
export {
  BOOK_FILE,
  CHAPTERS_DIR,
  STATE_DIR,
  STATE_FILE,
  bookFilePath,
  bookPath,
  checkBookPath,
  coverContentType,
  coverExtension,
  localMetadata,
  metadataDiff,
  metadataHash,
  normaliseGenres,
  normaliseTags,
  parseBook,
  readBook,
  remoteMetadata,
  serializeBook,
  validateSettings,
  writeBook,
  type Metadata,
} from "./book.js";
export { emptyState, readState, statePath, writeState } from "./state.js";
export { hashText, normaliseText, slugify } from "./text.js";
export {
  addChapter,
  findChapter,
  initBook,
  nextChapterNumber,
  readChapterText,
  updateBookSettings,
  writeChapterText,
  type AddChapterResult,
  type BookSettingsPatch,
  type ChapterText,
  type InitBookOptions,
} from "./local.js";
export { cloneBook, pull, push, status } from "./sync.js";
