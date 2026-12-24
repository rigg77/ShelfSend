import { libraryIcon } from "./library-icons";
import {
  sameIdentity, searchAvailableTitlePage, titleQuery, validIdentity,
  type BookIdentity, type DeviceBookReview,
} from "./kindle/book-identification";

export interface DeviceEditor {
  id: string;
  token: number;
  close(): void;
  update(review: DeviceBookReview): void;
}

/** The device version of the metadata editor is a draft held entirely by the
 * dialog. It has no catalog ID, mutation API, file handle or transfer hooks. */
export function editDeviceMetadata(options: {
  id: string; filename: string; review: DeviceBookReview; manual?: boolean; hasNext?: boolean;
  current: () => boolean;
  approve: (book: BookIdentity) => boolean | Promise<boolean>;
  closed: () => void;
}, lookup = searchAvailableTitlePage): DeviceEditor {
  const dialog = document.createElement("dialog");
  dialog.className = "library-app-shell device-metadata-editor";
  dialog.setAttribute("aria-labelledby", "device-editor-title");
  dialog.setAttribute("aria-describedby", "device-filename");
  dialog.innerHTML = `
    <header class="metadata-editor-head">
      <div><div class="library-sheet-eyebrow">On Device · Kindle</div>
        <h2 id="device-editor-title">Edit book metadata</h2><p id="device-filename"></p></div>
      <button type="button" class="library-sheet-close" aria-label="Close editor">×</button>
    </header>
    <div class="device-editor-body">
      <section aria-label="Search configured providers">
        <form class="device-search">
          <label for="device-query">Search configured providers by title</label>
          <div><input type="search" autocomplete="off" spellcheck="false" maxlength="160" id="device-query" placeholder="Type part of a title…">
          <button type="submit" aria-label="Search by title">${libraryIcon("search")}</button></div>
        </form>
        <div class="device-result-header"><span role="status"></span><button type="button" class="broaden" hidden>Broaden search</button></div>
        <div class="device-choices" aria-label="Possible matches"></div>
        <button type="button" class="more" hidden>Show more results</button>
      </section>
      <section class="device-draft" aria-label="Selected book">
        <h3>Book details</h3>
        <p>Select a result or enter the details yourself.</p>
        <label for="device-title">Title</label><input id="device-title" autocomplete="off" maxlength="300">
        <label for="device-authors">Authors <span> · one per line</span></label>
        <textarea id="device-authors" autocomplete="off" rows="4" maxlength="1290"></textarea>
        <small>Only the title is searched. Review the result before approving it.</small>
        <p class="device-error" role="alert"></p>
      </section>
    </div>
    <footer class="metadata-editor-footer">
      <span>Approval leaves the Kindle file and library unchanged.</span>
      <button type="button" class="cancel">Cancel</button>
      <button type="button" class="primary" disabled>Approve match</button>
    </footer>`;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const query = get<HTMLInputElement>("#device-query");
  const title = get<HTMLInputElement>("#device-title");
  const authors = get<HTMLTextAreaElement>("#device-authors");
  const results = get(".device-choices");
  const status = get('[role="status"]');
  const error = get(".device-error");
  const save = get<HTMLButtonElement>(".primary");
  if (options.hasNext) save.textContent = "Approve and next";
  const more = get<HTMLButtonElement>(".more");
  const broaden = get<HTMLButtonElement>(".broaden");
  get("#device-filename").textContent = options.filename;
  let saving = false;
  let providerSummary = "";
  let choices: BookIdentity[] = [];
  let selected: BookIdentity | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let closed = false, customQuery = false, broad = false, page = 0;
  function stop() {
    clearTimeout(timer);
    controller?.abort();
  }
  function close() {
    if (closed) return;
    closed = true;
    stop();
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    dialog.remove();
    options.closed();
  }
  function draft(): BookIdentity {
    const book: BookIdentity = { title: title.value.trim(), authors: authors.value.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean), source: "Manual" };
    return selected && sameIdentity({ ...book, year: selected.year }, selected) ? selected : book;
  }
  function validate() {
    const book = draft();
    error.textContent = "";
    save.disabled = saving || !validIdentity(book);
    if (save.disabled && book.title && book.authors.length) error.textContent = "Enter a title and up to eight authors, each under 161 characters.";
    results.querySelectorAll("button").forEach((button, i) => button.setAttribute("aria-pressed", String(book === choices[i])));
  }
  function select(book: BookIdentity) {
    selected = book;
    title.value = book.title;
    authors.value = book.authors.join("\n");
    validate();
  }
  function present(books: readonly BookIdentity[], append = false) {
    if (!append) {
      results.replaceChildren();
      choices = [];
      results.scrollTop = 0;
    }
    for (const book of books) {
      if (choices.some((other) => sameIdentity(other, book))) continue;
      choices.push(book);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "metadata-candidate-card";
      const name = document.createElement("strong");
      const byline = document.createElement("small");
      name.textContent = book.title;
      byline.textContent = [book.authors.join(", "), book.year, book.source].filter(Boolean).join(" · ");
      button.append(name, byline);
      button.setAttribute("aria-pressed", String(selected === book));
      button.addEventListener("click", () => select(book));
      results.append(button);
    }
  }
  function schedule(immediate = false, append = false) {
    stop();
    customQuery = true;
    const term = query.value.trim();
    const words = titleQuery(term, broad);
    more.hidden = true;
    broaden.hidden = !words;
    broaden.textContent = broad ? "Search by title" : "Broaden search";
    if (!append) {
      present([]);
      page = 0;
      providerSummary = "";
      if (selected && draft() === selected) {
        title.value = authors.value = "";
        selected = undefined;
        validate();
      }
    }
    if (!words || (!immediate && term.length < 3)) {
      status.textContent = term && !words ? "Use a book title without IDs or paths." : "Type a title. Press Enter for short titles.";
      return;
    }
    const current = new AbortController();
    controller = current;
    status.textContent = "Searching…";
    const next = page + 1;
    timer = setTimeout(async () => {
      try {
        const result = await lookup(term, current.signal, next, broad);
        if (current.signal.aborted || closed || !options.current()) return;
        present(result.books, append);
        page = next;
        more.hidden = !result.more;
        status.textContent = choices.length ? choices.length + (choices.length === 1 ? " result" : " results")
          : "No results. Try fewer words or enter details.";
        if (result.providers) providerSummary = result.providers.join(" / ");
        if (providerSummary) status.textContent += " — First page: " + providerSummary;
      } catch {
        if (current.signal.aborted || closed) return;
        status.textContent = "Search unavailable. Retry or enter details.";
        more.hidden = !append;
      }
    }, immediate ? 0 : 400);
  }
  function update(review: DeviceBookReview) {
    if (review.token !== options.review.token) return close();
    if (customQuery || closed) return;
    present(review.choices);
    status.textContent = review.state === "pending" ? "Searching…" : choices.length ? "Suggested matches" : "Start typing to search.";
  }
  query.value = options.review.hint ?? "";
  update(options.review);
  if (options.review.approved) select(options.review.approved);
  if (options.manual && !options.review.approved) title.value = options.review.hint ?? "";
  query.addEventListener("input", (event) => {
    if ((event as InputEvent).isComposing) { stop(); return; }
    broad = false;
    schedule();
  });
  query.addEventListener("compositionend", () => schedule());
  get("form").addEventListener("submit", (event) => { event.preventDefault(); schedule(true); });
  more.addEventListener("click", () => schedule(true, true));
  broaden.addEventListener("click", () => { broad = !broad; schedule(true); });
  title.addEventListener("input", validate);
  authors.addEventListener("input", validate);
  save.addEventListener("click", async () => {
    const book = draft();
    if (closed || !options.current()) return close();
    if (saving || !validIdentity(book)) return;
    saving = true;
    save.disabled = true;
    try {
      if (await options.approve(book)) return close();
    } catch {
      // Keep the draft open so the user can retry.
    } finally {
      saving = false;
      if (!closed) validate();
    }
    error.textContent = "Could not save the match. Check the connection and scan again.";
  });
  dialog.addEventListener("cancel", close);
  dialog.addEventListener("close", close);
  get(".library-sheet-close").addEventListener("click", close);
  get(".cancel").addEventListener("click", close);
  document.body.append(dialog);
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  (options.manual ? title : query).select();
  (options.manual ? title : query).focus();
  return { id: options.id, token: options.review.token, close, update };
}
