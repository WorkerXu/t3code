/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench rulebooks UI */
import { AlertCircleIcon, BookOpenIcon, DatabaseIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { CheckboxMark } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/utils";
import {
  fetchProjectCustomPages,
  type ProjectCustomPageSummaryData,
} from "../hindsight-project/api";
import { WorkbenchApiError, fetchMemoryBanks, type HindsightBankInfoData } from "../workbench/api";
import {
  importRulebookFromHindsightPage,
  isRulebooksAbortError,
  type ImportHindsightPageResult,
  type RulebookAvailableRepo,
  type RulebookGroup,
} from "./api";
import { isValidRulebookSlug, suggestRulebookSlug } from "./rulebooksHelpers";

interface RulebookHindsightImportDialogProps {
  readonly environmentId: string;
  readonly groups: readonly RulebookGroup[];
  readonly availableRepos: readonly RulebookAvailableRepo[];
  readonly onClose: () => void;
  readonly onImported: (result: ImportHindsightPageResult) => void;
}

interface BanksLoadState {
  readonly key: string;
  readonly banks: readonly HindsightBankInfoData[];
  readonly suggestedBankId: string | null;
  readonly error: string | null;
}

interface PagesLoadState {
  readonly key: string;
  readonly pages: readonly ProjectCustomPageSummaryData[];
  readonly error: string | null;
}

export function RulebookHindsightImportDialog({
  environmentId,
  groups,
  availableRepos,
  onClose,
  onImported,
}: RulebookHindsightImportDialogProps) {
  const [banksNonce, setBanksNonce] = useState(0);
  const [banksState, setBanksState] = useState<BanksLoadState | null>(null);
  const [chosenBankId, setChosenBankId] = useState<string | null>(null);

  const [pagesNonce, setPagesNonce] = useState(0);
  const [pagesState, setPagesState] = useState<PagesLoadState | null>(null);
  const [pageSearch, setPageSearch] = useState("");
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);

  const [packId, setPackId] = useState("");
  const [targetGroup, setTargetGroup] = useState<string>(() => groups[0]?.id ?? "engineering");
  const [selectedRepos, setSelectedRepos] = useState<readonly string[]>([]);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const banksKey = `${environmentId}\0${String(banksNonce)}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads local Hindsight banks when the import dialog opens or reloads
  useEffect(() => {
    const controller = new AbortController();
    void fetchMemoryBanks(environmentId, {}, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setBanksState({
          key: banksKey,
          banks: res.banks,
          suggestedBankId: res.suggestedBankId,
          error: null,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
        setBanksState({
          key: banksKey,
          banks: [],
          suggestedBankId: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取 Hindsight 记忆库失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, banksKey]);

  const banksLoading = banksState === null || banksState.key !== banksKey;
  const banksError = banksState?.key === banksKey ? banksState.error : null;
  const banks = banksState?.key === banksKey ? banksState.banks : [];

  const effectiveBankId = (() => {
    if (chosenBankId && banks.some((bank) => bank.bankId === chosenBankId)) {
      return chosenBankId;
    }
    if (
      banksState?.suggestedBankId &&
      banks.some((bank) => bank.bankId === banksState.suggestedBankId)
    ) {
      return banksState.suggestedBankId;
    }
    return banks[0]?.bankId ?? null;
  })();

  const pagesKey = effectiveBankId
    ? `${environmentId}\0${effectiveBankId}\0${String(pagesNonce)}`
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Hindsight knowledge pages whenever the chosen bank changes
  useEffect(() => {
    if (!effectiveBankId || !pagesKey) return;
    const controller = new AbortController();
    void fetchProjectCustomPages({
      environmentId,
      bankId: effectiveBankId,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setPagesState({ key: pagesKey, pages: res.pages, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
        setPagesState({
          key: pagesKey,
          pages: [],
          error: error instanceof WorkbenchApiError ? error.message : "读取知识页列表失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, effectiveBankId, pagesKey]);

  const pagesLoading = pagesKey !== null && (pagesState === null || pagesState.key !== pagesKey);
  const pagesError = pagesKey !== null && pagesState?.key === pagesKey ? pagesState.error : null;
  const pages = pagesKey !== null && pagesState?.key === pagesKey ? pagesState.pages : [];

  const lowerSearch = pageSearch.trim().toLowerCase();
  const filteredPages = lowerSearch
    ? pages.filter(
        (page) =>
          page.name.toLowerCase().includes(lowerSearch) ||
          page.folderPath.toLowerCase().includes(lowerSearch) ||
          page.consultScenario.toLowerCase().includes(lowerSearch),
      )
    : pages;

  const activePage = pages.find((page) => page.id === selectedPageId) ?? null;
  const trimmedPackId = packId.trim();
  const slugValid = trimmedPackId.length > 0 && isValidRulebookSlug(trimmedPackId);

  const handleSelectPage = (page: ProjectCustomPageSummaryData) => {
    setSelectedPageId(page.id);
    setPackId(suggestRulebookSlug(page.name, page.id));
    setImportError(null);
  };

  const toggleRepo = (repoName: string) => {
    setSelectedRepos((prev) =>
      prev.includes(repoName) ? prev.filter((item) => item !== repoName) : [...prev, repoName],
    );
  };

  const handleImport = async () => {
    if (importing || !effectiveBankId || !activePage || !slugValid) return;
    setImporting(true);
    setImportError(null);
    try {
      const result = await importRulebookFromHindsightPage({
        environmentId,
        bankId: effectiveBankId,
        pageId: activePage.id,
        packId: trimmedPackId,
        group: targetGroup,
        repos: selectedRepos,
      });
      setImporting(false);
      onImported(result);
    } catch (error: unknown) {
      setImporting(false);
      setImportError(
        error instanceof WorkbenchApiError ? error.message : "导入规范包失败，请重试。",
      );
    }
  };

  return createPortal(
    <div
      data-rulebook-hindsight-import-dialog="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !importing) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !importing) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="从 Hindsight 知识页迁入规范库"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <DatabaseIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="truncate text-sm font-semibold">从 Hindsight 知识页迁入</h2>
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={importing}
            aria-label="关闭导入弹窗"
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border/70 overflow-hidden sm:grid-cols-12 sm:divide-x sm:divide-y-0">
          {/* Left: Bank selector & pages list */}
          <div className="flex min-h-0 flex-col overflow-hidden bg-muted/20 sm:col-span-7">
            <div className="flex flex-col gap-2 border-b border-border/60 p-3">
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-xs text-muted-foreground">记忆库</span>
                <select
                  aria-label="选择 Hindsight 记忆库"
                  value={effectiveBankId ?? ""}
                  disabled={banksLoading || importing || banks.length === 0}
                  onChange={(event) => {
                    setChosenBankId(event.target.value || null);
                    setSelectedPageId(null);
                    setImportError(null);
                  }}
                  className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 disabled:opacity-60"
                >
                  {banks.length === 0 ? (
                    <option value="">{banksLoading ? "加载记忆库…" : "暂无可用记忆库"}</option>
                  ) : (
                    banks.map((bank) => (
                      <option key={bank.bankId} value={bank.bankId}>
                        {bank.name ? `${bank.name} (${bank.bankId})` : bank.bankId}
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div className="flex items-center gap-1.5">
                <SearchIcon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <Input
                    size="sm"
                    aria-label="搜索知识页"
                    value={pageSearch}
                    disabled={importing}
                    onChange={(event) => setPageSearch(event.currentTarget.value)}
                    placeholder="筛选知识页名称或目录…"
                  />
                </div>
              </div>
            </div>

            <div className="min-h-48 flex-1 overflow-y-auto p-2">
              {banksLoading || pagesLoading ? (
                <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在读取知识页…</span>
                </div>
              ) : banksError ? (
                <div
                  role="alert"
                  className="mx-1 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <span className="min-w-0 flex-1 truncate">{banksError}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setBanksNonce((n) => n + 1)}
                  >
                    重试
                  </Button>
                </div>
              ) : pagesError ? (
                <div
                  role="alert"
                  className="mx-1 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <span className="min-w-0 flex-1 truncate">{pagesError}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setPagesNonce((n) => n + 1)}
                  >
                    重试
                  </Button>
                </div>
              ) : filteredPages.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  {pages.length === 0 ? "当前记忆库暂无知识页" : "无匹配知识页"}
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  {filteredPages.map((page) => {
                    const selected = page.id === selectedPageId;
                    return (
                      <button
                        key={page.id}
                        type="button"
                        data-import-hindsight-page-id={page.id}
                        disabled={importing}
                        onClick={() => handleSelectPage(page)}
                        className={cn(
                          "flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors",
                          selected
                            ? "bg-accent text-accent-foreground ring-1 ring-border/70"
                            : "hover:bg-muted/60",
                        )}
                      >
                        <BookOpenIcon
                          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-medium text-foreground">
                            {page.name}
                          </span>
                          {page.folderPath ? (
                            <span className="block truncate text-2xs text-muted-foreground">
                              {page.folderPath}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right: Target rulebook configuration */}
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4 sm:col-span-5">
            <div className="space-y-1">
              <label
                htmlFor="rulebook-import-pack-id"
                className="block text-xs font-medium text-foreground"
              >
                目标规范包 ID（slug）
              </label>
              <Input
                id="rulebook-import-pack-id"
                size="sm"
                aria-label="目标规范包 ID"
                value={packId}
                disabled={importing}
                onChange={(event) => {
                  setPackId(event.currentTarget.value);
                  setImportError(null);
                }}
                placeholder="例如：t3-workbench-rules"
              />
              {trimmedPackId.length > 0 && !slugValid ? (
                <p className="text-2xs text-destructive">
                  仅限小写字母、数字与连字符，且不能以连字符开头
                </p>
              ) : null}
            </div>

            <div className="space-y-1">
              <label
                htmlFor="rulebook-import-group"
                className="block text-xs font-medium text-foreground"
              >
                虚拟分组
              </label>
              <select
                id="rulebook-import-group"
                aria-label="导入目标分组"
                value={targetGroup}
                disabled={importing}
                onChange={(event) => setTargetGroup(event.target.value)}
                className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 disabled:opacity-60"
              >
                {groups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">初始绑定仓库</span>
              {availableRepos.length === 0 ? (
                <p className="text-2xs text-muted-foreground">未检测到本机仓库，可稍后绑定</p>
              ) : (
                <div className="flex max-h-40 flex-col gap-1 overflow-y-auto rounded-lg border border-border/70 p-1.5">
                  {availableRepos.map((repo) => {
                    const checked = selectedRepos.includes(repo.name);
                    return (
                      <button
                        key={repo.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        disabled={importing}
                        onClick={() => toggleRepo(repo.name)}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-muted/60"
                      >
                        <CheckboxMark checked={checked} />
                        <span className="min-w-0 flex-1 truncate">{repo.name}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {importError ? (
              <div
                role="alert"
                className="flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
              >
                <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{importError}</span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2.5">
          <span className="truncate text-xs text-muted-foreground">
            {activePage ? `已选：${activePage.name}` : "请先选择一篇知识页"}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" size="xs" variant="ghost" disabled={importing} onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={importing || !effectiveBankId || !activePage || !slugValid}
              onClick={() => void handleImport()}
            >
              {importing ? <Spinner size="xs" aria-hidden="true" /> : null}
              导入为规范包
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
