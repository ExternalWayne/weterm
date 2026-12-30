import { Modal } from "../ui/spring";

interface Props {
  show: boolean;
  fileName: string;
  copyName: string;
  onReplace?: () => void;
  onRename: () => void;
  onCancel: () => void;
}

export default function ConfirmReplaceModal({ show, fileName, copyName, onReplace, onRename, onCancel }: Props) {
  return (
    <Modal show={show} onClose={onCancel} width={360}>
      <h3>File Already Exists</h3>
      <div className="confirm-body">
        <p><span className="confirm-file-highlight">"{fileName}"</span> already exists at the destination.</p>
      </div>
      <div className="confirm-actions">
        {onReplace && <button className="btn btn-block" onClick={onReplace}>Replace</button>}
        <button className="btn btn-block btn-ghost" onClick={onRename}>
          Keep Both (rename to "{copyName}")
        </button>
        <button className="btn btn-block btn-ghost" onClick={onCancel}>Cancel</button>
      </div>
    </Modal>
  );
}
