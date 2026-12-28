import { Router, Request, Response } from 'express';
import { runRefresh } from '../services/refresh';
import { isValidSecret } from '../utils/secret';

const router: Router = Router();

/**
 * POST /api/admin/refresh
 * Called every few minutes by a cron service. Looks for new results and renews the data and pages that depend on them.
 * Has a secret of its own, because ADMIN_CACHE_KEY can also erase the cache.
 * Header required: x-refresh-secret: <REFRESH_SECRET>
 */
router.post('/refresh', (req: Request, res: Response) => {
  if (!isValidSecret(req.headers['x-refresh-secret'], process.env.REFRESH_SECRET)) {
    res.status(401).json({ error: 'Unauthorized: Invalid or missing x-refresh-secret header' });
    return;
  }

  // Answered at once, because a run can take minutes and the cron service waits only 30 seconds
  res.status(202).json({ status: 'accepted' });
  runRefresh().catch((err) => console.error('[Refresh] Unexpected error:', err instanceof Error ? err.message : err));
});

export default router;
