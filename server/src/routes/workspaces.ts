import { Router, Request, Response, NextFunction } from "express";
import { requireAuth } from "../middleware/auth";
import {
  createWorkspace,
  deleteWorkspace,
  getWorkspace,
  inviteMember,
  listActivity,
  listMembers,
  listMessages,
  listWorkspaces,
  removeMember,
  updateMemberRole
} from "../controllers/workspaceController";
import { isObjectId } from "../utils/validation";

const router = Router();

function validateId(req: Request, res: Response, next: NextFunction) {
  if (!isObjectId(req.params.id)) {
    return res.status(404).json({ error: "Workspace not found" });
  }
  return next();
}

// Every workspace route needs a valid token; each handler then checks the
// caller's role in that workspace (auth/permissions.ts).
router.use(requireAuth);

router.get("/", listWorkspaces);
router.post("/", createWorkspace);
router.get("/:id", validateId, getWorkspace);
router.get("/:id/activity", validateId, listActivity);
router.get("/:id/messages", validateId, listMessages);
router.get("/:id/members", validateId, listMembers);
router.post("/:id/invite", validateId, inviteMember);
router.patch("/:id/members/:userId", validateId, updateMemberRole);
router.delete("/:id/members/:userId", validateId, removeMember);
router.delete("/:id", validateId, deleteWorkspace);

export default router;
