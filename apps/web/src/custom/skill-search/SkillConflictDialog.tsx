/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom manual-only reuse hint copy without modifying upstream i18n catalogs */
import { useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import type { WorkbenchConflict, WorkbenchTargetMode } from "./api";

export type SkillConflictChoice = "reuse" | "overwrite" | "cancel";

export function SkillConflictDialog(props: {
  readonly conflict: WorkbenchConflict;
  readonly targetMode: WorkbenchTargetMode;
  readonly manualOnly?: boolean | undefined;
  readonly busy: boolean;
  readonly onChoose: (choice: SkillConflictChoice) => void;
}) {
  const gt = useGT();
  const { conflict } = props;
  const overwriteCopy =
    props.targetMode === "magpie"
      ? gt`让 Magpie 从这个 Skill 的上游仓库来源重新安装并更新它，实际提交可能与这里预览的不同。来源不同的同名 Skill 不会被覆盖。`
      : gt`用刚预览的仓库提交替换本机内容。`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onChoose("cancel");
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`目标位置已有同名 Skill`}</DialogTitle>
          <DialogDescription>
            {gt`「${{ name: conflict.skillName }}」已经存在于 ${{ path: conflict.targetPath }}。请选择如何处理。`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm leading-relaxed">
            <p className="font-medium">{gt`复用本地`}</p>
            <p className="text-muted-foreground">
              {gt`保留本机现有的 Skill 内容，不下载、不覆盖；如果目标在 Magpie 资源库，会同时把它分发给当前智能体。`}
            </p>
            {props.manualOnly ? (
              <p className="mt-1 text-muted-foreground" data-skill-conflict-manual-only-note="true">
                已开启「仅手动调用」，复用本地时仍会补齐仅手动配置。
              </p>
            ) : null}
          </div>
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm leading-relaxed">
            <p className="font-medium">{gt`覆盖安装`}</p>
            <p className="text-muted-foreground">{overwriteCopy}</p>
            {conflict.overwriteBlockedReason === undefined ? null : (
              <p className="mt-1 text-destructive">{conflict.overwriteBlockedReason}</p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onChoose("cancel")}
          >
            {gt`取消`}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onChoose("reuse")}
          >
            {gt`复用本地`}
          </Button>
          <Button
            size="sm"
            variant="default"
            disabled={props.busy || !conflict.canOverwrite}
            onClick={() => props.onChoose("overwrite")}
          >
            {gt`覆盖安装`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
