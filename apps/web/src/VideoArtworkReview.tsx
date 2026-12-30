import { useEffect, useId, useRef, useState } from "react";
import { ApiError, api, post } from "./api.js";

type SceneReview = {
  id: string;
  review: string;
  versionId?: string;
  canApprove: boolean;
};
type ChapterReview = { chapter: number; scenes: SceneReview[] };
type ReviewResult = { proceed: boolean; approved: boolean };
type PendingReview = {
  chapters: ChapterReview[];
  finish: (result: ReviewResult) => void;
};

export function useVideoArtworkReview(slug: string) {
  const [pending, setPending] = useState<PendingReview>();
  const [checking, setChecking] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  const cancel = useRef<PendingReview["finish"] | undefined>(undefined);
  useEffect(() => () => {
    active.current?.abort();
    active.current = undefined;
    setChecking(false);
    cancel.current?.({ proceed: false, approved: false });
  }, [slug]);

  const checkArtwork = async (selection: { chapters: number[] } | { from?: number; to?: number }): Promise<ReviewResult> => {
    if (active.current || cancel.current) return { proceed: false, approved: false };
    const controller = new AbortController();
    active.current = controller;
    setChecking(true);
    let review: ChapterReview[];
    try {
      review = await api<ChapterReview[]>(`/stories/${slug}/video/artwork-review`, { method: "POST", body: JSON.stringify(selection), signal: controller.signal });
      if (controller.signal.aborted) return { proceed: false, approved: false };
    } catch (error) {
      if (controller.signal.aborted) return { proceed: false, approved: false };
      throw error;
    } finally {
      if (active.current === controller) active.current = undefined;
      if (!controller.signal.aborted) setChecking(false);
    }
    if (!review.length) return { proceed: true, approved: false };
    return new Promise(resolve => {
      const finish = (result: ReviewResult) => {
        cancel.current = undefined;
        setPending(undefined);
        resolve(result);
      };
      cancel.current = finish;
      setPending({ chapters: review, finish });
    });
  };

  return {
    checkArtwork,
    checkingArtwork: checking || Boolean(pending),
    artworkDialog: pending && <VideoArtworkReviewDialog slug={slug} {...pending} />,
  };
}

function VideoArtworkReviewDialog({ slug, chapters, finish }: PendingReview & { slug: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [remaining, setRemaining] = useState(chapters);
  const [working, setWorking] = useState(false);
  const [approved, setApproved] = useState(false);
  const [approvalBlocked, setApprovalBlocked] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  useEffect(() => { dialog.current?.showModal(); }, []);

  const approve = async (selection: ChapterReview[]) => {
    setWorking(true);
    setErrors([]);
    setApprovalBlocked(false);
    const scenes = selection.flatMap(({ chapter, scenes }) => scenes.filter(scene => scene.canApprove)
      .map(({ id, versionId }) => ({ chapter, id, versionId })));
    try {
      const { approved: saved, failures } = await post<{
        approved: Array<{ chapter: number; id: string }>;
        failures: string[];
      }>(`/stories/${slug}/video/artwork-review/approve`, { scenes });
      if (saved.length) {
        setApproved(true);
        const keys = new Set(saved.map(scene => `${scene.chapter}/${scene.id}`));
        const unresolved = remaining.map(group => ({
          ...group, scenes: group.scenes.filter(scene => !keys.has(`${group.chapter}/${scene.id}`)),
        }));
        if (!failures.length && unresolved.every(group => !group.scenes.length)) {
          finish({ proceed: true, approved: true });
          return;
        }
        setRemaining(unresolved);
      }
      setErrors(failures);
    } catch (error) {
      setApprovalBlocked(error instanceof ApiError && error.code === "ARTWORK_APPROVAL_BUSY");
      setErrors([error instanceof Error ? error.message : String(error)]);
    } finally {
      setWorking(false);
    }
  };

  const groups = remaining.filter(group => group.scenes.length);
  return <dialog ref={dialog} className="stage-modal video-artwork-review" aria-labelledby={title}
    onCancel={event => { event.preventDefault(); if (!working) finish({ proceed: false, approved }); }}>
    <header>
      <h3 id={title}>Review scene artwork</h3>
      <button className="button" disabled={working} onClick={() => finish({ proceed: false, approved })}>Cancel</button>
    </header>
    <p>Approve the latest saved image for each scene listed below. Approval selects that version for video and can override a previous rejection. Once all approvals are saved, this dialog closes and the video workflow continues.</p>
    {groups.map(group => <section key={group.chapter}>
      <header>
        <h4>Chapter {group.chapter}</h4>
        <button className="button" disabled={working || !group.scenes.some(scene => scene.canApprove)}
          onClick={() => void approve([group])}>Approve all chapter scenes</button>
      </header>
      <ul>{group.scenes.map(scene => <li key={scene.id}>
        {scene.id} · {scene.review.replaceAll("-", " ")} · {scene.canApprove
          ? scene.versionId ?? "saved image"
          : "No intact latest image. Check Scenes / Artwork."}
      </li>)}</ul>
    </section>)}
    {!groups.length && <p>All listed scenes are approved.</p>}
    {groups.some(group => group.scenes.some(scene => ["rejected", "needs-regeneration"].includes(scene.review))) &&
      <p>Scenes still marked rejected or needing regeneration can block rendering. Resolve them in Scenes / Artwork or include artwork generation in your batch.</p>}
    {errors.length > 0 && <ul role="alert">{errors.map(error => <li key={error}>{error}</li>)}</ul>}
    <footer>
      <button className="button primary" disabled={working || !groups.some(group => group.scenes.some(scene => scene.canApprove))}
        onClick={() => void approve(groups)}>{working ? "Approving…" : "Approve all"}</button>
      <button className="button" disabled={working || approvalBlocked} onClick={() => finish({ proceed: true, approved })}>
        {groups.length ? "Continue with remaining reviews" : "Continue to video"}
      </button>
    </footer>
  </dialog>;
}
