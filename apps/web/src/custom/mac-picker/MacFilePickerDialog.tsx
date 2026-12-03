import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import type { FsPickerMode } from "./api";
import { MacFilePicker } from "./MacFilePicker";
import type { PickerSelectionEntry } from "./macPicker.logic";

export interface MacFilePickerDialogProps {
  readonly environmentId: string;
  readonly mode: FsPickerMode;
  readonly title?: string;
  readonly initialDir?: string | null;
  readonly projectCwd?: string | null;
  readonly confirmLabel?: string;
  readonly busy?: boolean;
  readonly onSelect: (entry: PickerSelectionEntry) => void;
  readonly onCancel: () => void;
}

export function MacFilePickerDialog(props: MacFilePickerDialogProps) {
  const defaultTitle =
    props.mode === "directory"
      ? "选择文件夹"
      : props.mode === "file"
        ? "选择文件"
        : "选择文件或文件夹";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onCancel();
      }}
    >
      <DialogPopup className="sm:max-w-4xl">
        <div className="flex min-h-0 flex-col overflow-hidden">
          <DialogHeader>
            <DialogTitle>{props.title ?? defaultTitle}</DialogTitle>
          </DialogHeader>
          <div className="px-6 pb-5">
            <MacFilePicker
              embedded
              environmentId={props.environmentId}
              mode={props.mode}
              {...(props.initialDir !== undefined ? { initialDir: props.initialDir } : {})}
              {...(props.projectCwd !== undefined ? { projectCwd: props.projectCwd } : {})}
              {...(props.confirmLabel !== undefined ? { confirmLabel: props.confirmLabel } : {})}
              {...(props.busy !== undefined ? { busy: props.busy } : {})}
              onSelect={props.onSelect}
              onCancel={props.onCancel}
            />
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
