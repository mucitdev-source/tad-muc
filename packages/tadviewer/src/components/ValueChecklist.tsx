/**
 * Excel-style checklist of a column's distinct values, with row counts,
 * case-insensitive search, "(Pilih semua)", "(Pilih semua hasil pencarian)",
 * "(Kosong)" for NULL, and a paste box for a list of values (one per line).
 *
 * Used by the column header filter popup and by the sidebar filter rows for
 * the "in..." / "not in..." operators.
 *
 * The selection is kept as "base + toggled" so that "all values selected" is
 * cheap even for a column with a million distinct values:
 *   checked(v) = (base === "all") XOR toggled.has(v)
 */
import * as React from "react";
import { useEffect, useRef, useState } from "react";
import * as reltab from "reltab";
import { Button, Checkbox, InputGroup, Spinner, TextArea } from "@blueprintjs/core";
import {
  ColumnFilterState,
  countEmpty,
  fetchDistinctValues,
  parsePastedValues,
  valueListFilter,
  ValueCount,
} from "../columnFilter";
import { BinRelExp, SubExp } from "reltab";

export interface ChecklistSelection {
  base: "all" | "none";
  toggled: Set<string>;
  /** "(Kosong)" checked */
  empty: boolean;
  /** "(Pilih semua hasil pencarian)" over more values than are loaded:
   * keep rows whose value contains this text. */
  containsText?: string;
}

export const allSelected = (): ChecklistSelection => ({
  base: "all",
  toggled: new Set(),
  empty: true,
});

export const noneSelected = (): ChecklistSelection => ({
  base: "none",
  toggled: new Set(),
  empty: false,
});

export const isChecked = (sel: ChecklistSelection, v: string): boolean =>
  (sel.base === "all") !== sel.toggled.has(v);

/** Nothing would pass the filter. */
export const selectionIsEmpty = (sel: ChecklistSelection): boolean =>
  sel.containsText == null &&
  sel.base === "none" &&
  sel.toggled.size === 0 &&
  !sel.empty;

export const selectionIsAll = (sel: ChecklistSelection): boolean =>
  sel.containsText == null &&
  sel.base === "all" &&
  sel.toggled.size === 0 &&
  sel.empty;

/**
 * Conditions for a checklist selection. `exclude` ("Kecualikan nilai
 * terpilih") drops the checked values instead of keeping them.
 * Returns null when nothing needs filtering (everything kept) and [] when
 * nothing would be kept.
 */
export const selectionToSubExps = (
  colId: string,
  sel: ChecklistSelection,
  exclude: boolean
): SubExp[] | null => {
  if (sel.containsText != null) {
    return [
      new BinRelExp(
        exclude ? "NOTCONTAINS" : "CONTAINS",
        reltab.col(colId),
        reltab.constVal(sel.containsText)
      ),
    ];
  }
  const values = Array.from(sel.toggled);
  if (sel.base === "none") {
    // the toggled values (and maybe empty) are checked
    if (values.length === 0 && !sel.empty) return exclude ? null : [];
    return valueListFilter(colId, values, sel.empty, exclude);
  }
  // base "all": the toggled values (and maybe empty) are unchecked
  const dropEmpty = !sel.empty;
  if (values.length === 0 && !dropEmpty) return exclude ? [] : null;
  return valueListFilter(colId, values, dropEmpty, !exclude);
};

/** Checklist selection that shows an existing column filter. */
export const selectionFromState = (
  st: ColumnFilterState
): ChecklistSelection => {
  if (st.kind === "values") {
    return st.mode === "only"
      ? { base: "none", toggled: new Set(st.values), empty: st.empty }
      : { base: "all", toggled: new Set(st.values), empty: !st.empty };
  }
  if (st.kind === "null") {
    return st.isNull
      ? { base: "none", toggled: new Set(), empty: true }
      : { base: "all", toggled: new Set(), empty: false };
  }
  return allSelected();
};

const PAGE_SIZE = 250;
/** Values listed without a search; the rest are reached by searching. */
export const MAX_LISTED_VALUES = 1000;

const fmtId = (n: number) => n.toLocaleString("id-ID");

export interface ValueChecklistProps {
  dbc: reltab.DataSourceConnection;
  /** values are listed from this query (base query + other filters) */
  sourceQuery: reltab.QueryExp;
  columnId: string;
  selection: ChecklistSelection;
  onChange: (sel: ChecklistSelection) => void;
  /** show the "(Kosong)" entry (not for the sidebar in... operator) */
  showEmpty?: boolean;
  /** "(Pilih semua)" means every value, not only the listed ones */
  allMeansEverything?: boolean;
  autoFocus?: boolean;
  /** "(Pilih semua hasil pencarian)" with more matches than are loaded may
   * select "every value containing the search text" (containsText). The
   * sidebar in... operator can only hold a value list, so it sets this to
   * false: the matches are then loaded (up to SEARCH_SELECT_MAX). */
  allowContainsMode?: boolean;
}

/** most values "(Pilih semua hasil pencarian)" adds as a value list */
export const SEARCH_SELECT_MAX = 5000;

export const ValueChecklist: React.FunctionComponent<ValueChecklistProps> = ({
  dbc,
  sourceQuery,
  columnId,
  selection,
  onChange,
  showEmpty = true,
  allMeansEverything = true,
  autoFocus = false,
  allowContainsMode = true,
}) => {
  const [search, setSearch] = useState("");
  const [effSearch, setEffSearch] = useState("");
  const [items, setItems] = useState<ValueCount[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [emptyCount, setEmptyCount] = useState<number | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const reqId = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  // debounce the search box
  useEffect(() => {
    const t = setTimeout(() => setEffSearch(search), 250);
    return () => clearTimeout(t);
  }, [search]);

  const loadPage = async (offset: number, replace: boolean) => {
    const myReq = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const page = await fetchDistinctValues(
        dbc,
        sourceQuery,
        columnId,
        effSearch,
        offset,
        PAGE_SIZE
      );
      if (myReq !== reqId.current) return;
      setItems((prev) => (replace ? page : prev.concat(page)));
      setHasMore(page.length === PAGE_SIZE);
    } catch (e) {
      if (myReq !== reqId.current) return;
      setError((e as Error).message);
    } finally {
      if (myReq === reqId.current) setLoading(false);
    }
  };

  useEffect(() => {
    setItems([]);
    setHasMore(false);
    if (listRef.current) listRef.current.scrollTop = 0;
    loadPage(0, true);
  }, [dbc, sourceQuery, columnId, effSearch]);

  useEffect(() => {
    if (!showEmpty) return;
    let live = true;
    countEmpty(dbc, sourceQuery, columnId)
      .then((n) => live && setEmptyCount(n))
      .catch(() => live && setEmptyCount(null));
    return () => {
      live = false;
    };
  }, [dbc, sourceQuery, columnId, showEmpty]);

  const listCap = effSearch.length > 0 ? Infinity : MAX_LISTED_VALUES;
  const capped = items.length >= listCap;
  const canLoadMore = hasMore && !capped;

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (
      canLoadMore &&
      !loading &&
      el.scrollTop + el.clientHeight >= el.scrollHeight - 40
    ) {
      loadPage(items.length, false);
    }
  };

  /*
   * MUC: in "contains" mode the checked values are "every value containing
   * containsText". Changing one value must keep the others: that is only
   * possible when all of them are loaded (same search, no more pages);
   * otherwise single values are locked until the mode is switched off.
   */
  const containsActive = selection.containsText != null;
  const canMaterialize =
    containsActive && selection.containsText === effSearch && !hasMore;
  const lockedByContains = containsActive && !canMaterialize;
  const baseForEdit = (): ChecklistSelection =>
    canMaterialize
      ? {
          base: "none",
          toggled: new Set(items.map((it) => it.value)),
          empty: false,
        }
      : selection;

  const toggleValue = (v: string) => {
    if (lockedByContains) return;
    const cur = baseForEdit();
    const toggled = new Set(cur.toggled);
    if (toggled.has(v)) toggled.delete(v);
    else toggled.add(v);
    onChange({ ...cur, toggled, containsText: undefined });
  };

  // ---- "(Pilih semua)" ----
  const visible = capped ? items.slice(0, listCap) : items;
  let allState: "all" | "none" | "some";
  if (allMeansEverything) {
    allState = selectionIsAll(selection)
      ? "all"
      : selectionIsEmpty(selection)
      ? "none"
      : "some";
  } else {
    const n = visible.filter((it) => isChecked(selection, it.value)).length;
    allState =
      n === 0 && selection.toggled.size === 0
        ? "none"
        : n === visible.length && visible.length > 0
        ? "all"
        : "some";
  }
  const handleSelectAll = () => {
    if (allMeansEverything) {
      onChange(allState === "all" ? noneSelected() : allSelected());
    } else {
      onChange(
        allState === "all"
          ? noneSelected()
          : {
              base: "none",
              toggled: new Set(visible.map((it) => it.value)),
              empty: false,
            }
      );
    }
  };

  // ---- "(Pilih semua hasil pencarian)": replace the selection ----
  const searchAllChecked =
    effSearch.length > 0 &&
    (selection.containsText === effSearch ||
      (selection.base === "none" &&
        !selection.empty &&
        !hasMore &&
        items.length > 0 &&
        selection.toggled.size === items.length &&
        items.every((it) => selection.toggled.has(it.value))));
  const [searchSelectNote, setSearchSelectNote] = useState<string | null>(
    null
  );
  useEffect(() => setSearchSelectNote(null), [effSearch, columnId]);
  const handleSelectSearch = async () => {
    setSearchSelectNote(null);
    if (searchAllChecked) {
      onChange(noneSelected());
    } else if (!hasMore) {
      onChange({
        base: "none",
        toggled: new Set(items.map((it) => it.value)),
        empty: false,
      });
    } else if (allowContainsMode) {
      // more matches than are loaded: filter on the search text itself
      onChange({ ...noneSelected(), containsText: effSearch });
    } else {
      // value list only: load the matches (bounded), never select nothing
      const search = effSearch;
      setLoading(true);
      try {
        const all = await fetchDistinctValues(
          dbc,
          sourceQuery,
          columnId,
          search,
          0,
          SEARCH_SELECT_MAX + 1
        );
        if (all.length > SEARCH_SELECT_MAX) {
          setSearchSelectNote(
            `Lebih dari ${fmtId(
              SEARCH_SELECT_MAX
            )} nilai cocok. Persempit pencarian, atau pakai filter "contains".`
          );
        } else if (all.length > 0) {
          onChange({
            base: "none",
            toggled: new Set(all.map((it) => it.value)),
            empty: false,
          });
        }
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    }
  };

  const applyPaste = () => {
    const vals = parsePastedValues(pasteText);
    onChange({ base: "none", toggled: new Set(vals), empty: false });
    setPasteOpen(false);
  };

  const selectedCountText = (() => {
    if (selection.containsText != null) {
      return `Semua nilai yang mengandung "${selection.containsText}"`;
    }
    if (selection.base === "none") {
      const n = selection.toggled.size + (selection.empty ? 1 : 0);
      return `${fmtId(n)} nilai dipilih`;
    }
    const n = selection.toggled.size + (selection.empty || !showEmpty ? 0 : 1);
    return n === 0 ? "Semua nilai dipilih" : `Semua kecuali ${fmtId(n)} nilai`;
  })();

  const showEmptyRow = showEmpty && effSearch.length === 0 && (emptyCount ?? 0) > 0;
  const emptyChecked =
    selection.containsText == null &&
    (selection.base === "all" ? selection.empty : selection.empty);

  return (
    <div className="tad-value-checklist">
      <InputGroup
        leftIcon="search"
        placeholder="Cari nilai..."
        value={search}
        autoFocus={autoFocus}
        onChange={(e) => setSearch(e.target.value)}
        rightElement={
          loading ? <Spinner size={14} className="tad-vcl-spinner" /> : undefined
        }
        small
      />
      <div className="tad-vcl-list" ref={listRef} onScroll={handleScroll}>
        {effSearch.length === 0 ? (
          <Checkbox
            className="tad-vcl-item tad-vcl-special"
            checked={allState === "all"}
            indeterminate={allState === "some"}
            onChange={handleSelectAll}
            label="(Pilih semua)"
          />
        ) : (
          <Checkbox
            className="tad-vcl-item tad-vcl-special"
            checked={searchAllChecked}
            onChange={handleSelectSearch}
            disabled={items.length === 0}
            label="(Pilih semua hasil pencarian)"
          />
        )}
        {showEmptyRow ? (
          <Checkbox
            className="tad-vcl-item tad-vcl-special"
            checked={emptyChecked}
            disabled={lockedByContains}
            onChange={() => {
              if (lockedByContains) return;
              const cur = baseForEdit();
              onChange({
                ...cur,
                empty: !cur.empty,
                containsText: undefined,
              });
            }}
          >
            (Kosong)
            <span className="tad-vcl-count">({fmtId(emptyCount ?? 0)})</span>
          </Checkbox>
        ) : null}
        {visible.map((it) => (
          <Checkbox
            key={it.value}
            className="tad-vcl-item"
            checked={
              selection.containsText != null
                ? it.value
                    .toLowerCase()
                    .includes(selection.containsText.toLowerCase())
                : isChecked(selection, it.value)
            }
            disabled={lockedByContains}
            onChange={() => toggleValue(it.value)}
          >
            <span className="tad-vcl-value" title={it.value}>
              {it.value === "" ? "(teks kosong)" : it.value}
            </span>
            <span className="tad-vcl-count">({fmtId(it.count)})</span>
          </Checkbox>
        ))}
        {!loading && items.length === 0 && !error ? (
          <div className="tad-vcl-note">Tidak ada nilai.</div>
        ) : null}
        {capped && hasMore ? (
          <div className="tad-vcl-note">
            Menampilkan {fmtId(MAX_LISTED_VALUES)} nilai pertama. Gunakan
            pencarian untuk nilai lainnya.
          </div>
        ) : null}
        {lockedByContains ? (
          <div className="tad-vcl-note">
            Semua nilai yang mengandung "{selection.containsText}" dipilih.
            Hapus centang "(Pilih semua hasil pencarian)" untuk memilih nilai
            satu per satu.
          </div>
        ) : null}
        {searchSelectNote ? (
          <div className="tad-vcl-note tad-vcl-error">{searchSelectNote}</div>
        ) : null}
        {error ? <div className="tad-vcl-note tad-vcl-error">{error}</div> : null}
      </div>
      <div className="tad-vcl-footer">
        <span className="tad-vcl-summary">{selectedCountText}</span>
        <Button
          small
          minimal
          icon="clipboard"
          onClick={() => setPasteOpen(!pasteOpen)}
          active={pasteOpen}
        >
          Tempel daftar...
        </Button>
      </div>
      {pasteOpen ? (
        <div className="tad-vcl-paste">
          <TextArea
            fill
            small
            rows={5}
            placeholder={
              "Tempel nilai, satu per baris\n(mis. hasil copy satu kolom dari Excel).\nTitik koma ; juga boleh sebagai pemisah."
            }
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
          />
          <div className="tad-vcl-paste-actions">
            <span className="tad-vcl-summary">
              {fmtId(parsePastedValues(pasteText).length)} nilai
            </span>
            <Button
              small
              intent="primary"
              disabled={parsePastedValues(pasteText).length === 0}
              onClick={applyPaste}
            >
              Pakai daftar ini
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
};
