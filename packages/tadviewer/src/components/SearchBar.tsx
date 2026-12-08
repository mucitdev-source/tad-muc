/**
 * MUC (docs/PRD-produktivitas-konsultan.md F2): Ctrl+F searches every shown
 * column; only matching rows stay in the view (pivots are recomputed from
 * them). "Jadikan filter" turns the search into a saved filter condition.
 */
import * as React from "react";
import { Button, HTMLSelect, InputGroup } from "@blueprintjs/core";
import { StateRef } from "oneref";
import { AppState } from "../AppState";
import { ViewState } from "../ViewState";
import * as actions from "../actions";
import { MIN_SEARCH_LENGTH } from "../searchFilter";
import { overlayActive } from "./DataGrid";

/** dispatched on window to open the search bar (Footer "Cari" link) */
export const OPEN_SEARCH_EVENT = "tad-open-search";
const DEBOUNCE_MS = 400;
const ALL = "";

export interface SearchBarProps {
  viewState: ViewState;
  stateRef: StateRef<AppState>;
}

export const SearchBar: React.FC<SearchBarProps> = ({ viewState, stateRef }) => {
  const vp = viewState.viewParams;
  const [open, setOpen] = React.useState(false);
  const [text, setText] = React.useState(vp.searchText ?? "");
  const [columnId, setColumnId] = React.useState(ALL);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const timer = React.useRef<any>(null);

  const run = (t: string, c: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    actions.setSearch(t, c === ALL ? null : c, stateRef);
  };
  const runLater = (t: string, c: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => run(t, c), DEBOUNCE_MS);
  };

  const openBar = () => {
    setOpen(true);
    setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
  };
  const closeBar = () => {
    setOpen(false);
    setText("");
    run("", ALL);
  };

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "f" || overlayActive(e.target)) return;
      e.preventDefault();
      openBar();
    };
    const onOpen = () => openBar();
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener(OPEN_SEARCH_EVENT, onOpen);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener(OPEN_SEARCH_EVENT, onOpen);
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // another file opened in this window: start without a search
  React.useEffect(() => {
    setText("");
    setColumnId(ALL);
    setOpen(false);
  }, [viewState.rawBaseQuery]);

  if (!open) return null;

  const tooShort = text.trim().length > 0 && text.trim().length < MIN_SEARCH_LENGTH;
  const schema = viewState.baseSchema;
  const columns = vp.displayColumns.filter((c) => c !== "Rec");
  const qv = viewState.queryView;
  const status =
    vp.searchExp != null && qv != null
      ? `${qv.filterRowCount.toLocaleString("id-ID")} baris cocok`
      : tooShort
      ? `Ketik minimal ${MIN_SEARCH_LENGTH} karakter`
      : "";

  return (
    <div className="tad-search-bar" role="search">
      <InputGroup
        inputRef={(el) => (inputRef.current = el)}
        className="tad-search-input"
        leftIcon="search"
        small
        placeholder="Cari di tabel"
        aria-label="Cari di tabel"
        value={text}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
          setText(e.target.value);
          runLater(e.target.value, columnId);
        }}
        onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
          if (e.key === "Escape") {
            e.preventDefault();
            closeBar();
          } else if (e.key === "Enter") {
            e.preventDefault();
            run(text, columnId);
          }
        }}
      />
      <HTMLSelect
        minimal
        value={columnId}
        aria-label="Kolom yang dicari"
        onChange={(e) => {
          setColumnId(e.currentTarget.value);
          run(text, e.currentTarget.value);
        }}
      >
        <option value={ALL}>Semua kolom</option>
        {columns.map((c) => (
          <option key={c} value={c}>
            {schema.displayName(c)}
          </option>
        ))}
      </HTMLSelect>
      <span className="tad-search-status" aria-live="polite">
        {status}
      </span>
      <Button
        small
        text="Jadikan filter"
        title="Simpan pencarian ini sebagai filter"
        disabled={vp.searchExp == null}
        onClick={() => {
          actions.searchToFilter(stateRef);
          setOpen(false);
          setText("");
        }}
      />
      <Button
        small
        minimal
        icon="cross"
        title="Tutup pencarian (Esc)"
        aria-label="Tutup pencarian"
        onClick={closeBar}
      />
    </div>
  );
};
