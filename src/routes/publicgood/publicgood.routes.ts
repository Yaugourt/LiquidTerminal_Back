import express, { Request, Response, RequestHandler, NextFunction } from 'express';
import { PublicGoodService } from '../../services/publicgood/publicgood.service';
import { validateRequest } from '../../middleware/validation/validation.middleware';
import { publicGoodCreateSchema, publicGoodUpdateSchema, publicGoodReviewSchema, publicGoodQuerySchema } from '../../schemas/publicgood.schema';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { PublicGoodError } from '../../errors/publicgood.errors';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { validatePrivyToken, optionalPrivyToken } from '../../middleware/authMiddleware';
import { requireModerator } from '../../middleware/roleMiddleware';
import { 
  uploadPublicGoodFilesR2, 
  handlePublicGoodUploadErrorR2, 
  validateAndUploadPublicGoodToR2, 
  getPublicGoodUploadedUrls 
} from '../../middleware/publicgood-upload-r2.middleware';
import { discardUploads, orDiscardUploads } from '../../middleware/upload-r2.middleware';
import { prisma } from '../../core/prisma.service';
import { publicGoodsSummary } from '../../services/publicgood/publicgood.summary';
import { toPublicGood, toPublicGoods, toSubmitterView, toSubmitterViews } from '../../services/publicgood/publicgood.public';

const router = express.Router();
const publicGoodService = new PublicGoodService();

/**
 * Removes the files of a submission or an edit that did not go through. A refusal comes before anything is written. Any
 * other failure can come after: the row is written, then its author is read in another database. Files a row shows stay.
 */
async function discardUnsavedUploads(req: Request, failure: unknown): Promise<void> {
  const { logo, banner, screenshots = [] } = getPublicGoodUploadedUrls(req);
  const urls = [logo, banner, ...screenshots].filter((url): url is string => !!url);
  if (urls.length === 0) return;
  if (failure && !(failure instanceof PublicGoodError) && await publicGoodService.usesFiles(urls)) return;
  await discardUploads(req);
}

// Appliquer le rate limiting à toutes les routes
router.use(marketRateLimiter);

// ========== ROUTE 1: GET /publicgoods - Liste paginée avec filtres ==========
// Non-approved submissions carry personal contact data (submitter email):
// only moderators/admins may list them. Everyone else is forced to APPROVED.
router.get('/', optionalPrivyToken, (async (req: Request, res: Response) => {
  try {
    const query = { ...req.query };
    const privyUserId = req.user?.sub;
    const user = privyUserId
      ? await prisma.user.findUnique({ where: { privyUserId } })
      : null;
    const isModerator = user?.role === 'MODERATOR' || user?.role === 'ADMIN';
    const requestedStatus = String(query.status || 'approved').toLowerCase();
    if (requestedStatus !== 'approved' && !isModerator) {
      query.status = 'approved';
    }

    const publicGoods = await publicGoodService.getAll(query);
    // The contacts of the developer and the submitting account are for moderators only (toPublicGood).
    res.json({
      success: true,
      data: isModerator ? publicGoods.data : toPublicGoods(publicGoods.data),
      pagination: publicGoods.pagination
    });
  } catch (error) {
    logDeduplicator.error('Error fetching public goods:', { error: error instanceof Error ? error.message : String(error), query: req.query });
    if (error instanceof PublicGoodError) {
      return res.status(error.statusCode).json({
        success: false,
        error: error.message,
        code: error.code
      });
    }
    res.status(500).json({ 
      success: false,
      error: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR'
    });
  }
}) as RequestHandler);

// ========== ROUTE 8: GET /publicgoods/pending - Liste des projets en attente (MODERATOR only) ==========
router.get('/pending', validatePrivyToken, requireModerator, (async (req: Request, res: Response) => {
  try {
    const publicGoods = await publicGoodService.getPending(req.query);
    res.json({
      success: true,
      data: publicGoods.data,
      pagination: publicGoods.pagination
    });
  } catch (error) {
    logDeduplicator.error('Error fetching pending public goods:', { error: error instanceof Error ? error.message : String(error), query: req.query });
    if (error instanceof PublicGoodError) {
      return res.status(error.statusCode).json({
        success: false,
        error: error.message,
        code: error.code
      });
    }
    res.status(500).json({ 
      success: false,
      error: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR'
    });
  }
}) as RequestHandler);

// ========== ROUTE 3: GET /publicgoods/my-submissions - Projets de l'user connecté ==========
router.get('/my-submissions', validatePrivyToken, (async (req: Request, res: Response) => {
  try {
    const privyUserId = req.user?.sub;
    if (!privyUserId) {
      return res.status(401).json({ 
        success: false, 
        error: 'User not authenticated', 
        code: 'UNAUTHENTICATED' 
      });
    }

    // Récupérer l'utilisateur depuis la DB
    const user = await prisma.user.findUnique({ where: { privyUserId } });
    if (!user) {
      return res.status(401).json({ 
        success: false, 
        error: 'User not found', 
        code: 'USER_NOT_FOUND' 
      });
    }

    const publicGoods = await publicGoodService.getBySubmitter(user.id, req.query);
    // The moderator's internal notes never reach the submitter: a refusal is explained by rejectionReason (Q290).
    res.json({
      success: true,
      data: toSubmitterViews(publicGoods.data),
      pagination: publicGoods.pagination
    });
  } catch (error) {
    logDeduplicator.error('Error fetching user public goods:', { error: error instanceof Error ? error.message : String(error), privyUserId: req.user?.sub });
    if (error instanceof PublicGoodError) {
      return res.status(error.statusCode).json({
        success: false,
        error: error.message,
        code: error.code
      });
    }
    res.status(500).json({ 
      success: false,
      error: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR'
    });
  }
}) as RequestHandler);

// ========== GET /publicgoods/summary - Counts of the approved entries (public) ==========
// Only approved entries are counted: in review and rejected are not public.
router.get('/summary', (async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await publicGoodsSummary() });
  } catch (error) {
    logDeduplicator.error('Error building the public goods summary:', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Internal server error', code: 'INTERNAL_SERVER_ERROR' });
  }
}) as RequestHandler);

// ========== ROUTE 2: GET /publicgoods/:id - Détail d'un projet ==========
// Same privacy rule as the list: a non-approved submission is only visible
// to its submitter and to moderators/admins. Anonymous callers get 404
// (not 403) so the existence of pending submissions is not disclosed.
router.get('/:id', optionalPrivyToken, (async (req: Request, res: Response) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid ID format',
        code: 'INVALID_ID_FORMAT'
      });
    }

    const publicGood = await publicGoodService.getById(id);

    const privyUserId = req.user?.sub;
    const user = privyUserId
      ? await prisma.user.findUnique({ where: { privyUserId } })
      : null;
    const isModerator = user?.role === 'MODERATOR' || user?.role === 'ADMIN';
    const isSubmitter = user !== null && user !== undefined && publicGood.submitterId === user.id;
    if (publicGood.status !== 'APPROVED' && !isModerator && !isSubmitter) {
      return res.status(404).json({
        success: false,
        error: 'Public good not found',
        code: 'PUBLIC_GOOD_NOT_FOUND'
      });
    }

    // A visitor never gets the contacts of the developer nor the submitting account (toPublicGood).
    res.json({
      success: true,
      data: isModerator ? publicGood : isSubmitter ? toSubmitterView(publicGood) : toPublicGood(publicGood)
    });
  } catch (error) {
    logDeduplicator.error('Error fetching public good:', { error: error instanceof Error ? error.message : String(error), id: req.params.id });
    if (error instanceof PublicGoodError) {
      return res.status(error.statusCode).json({
        success: false,
        error: error.message,
        code: error.code
      });
    }
    res.status(500).json({ 
      success: false,
      error: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR'
    });
  }
}) as RequestHandler);

// ========== ROUTE 4: POST /publicgoods - Créer un projet avec upload (R2) ==========
router.post('/', 
  validatePrivyToken,
  uploadPublicGoodFilesR2,
  handlePublicGoodUploadErrorR2,
  validateAndUploadPublicGoodToR2,
  // Parser les JSON strings avant validation
  orDiscardUploads((req: Request, res: Response, next: NextFunction) => {
    try {
      // Parser targetUsers si c'est une string JSON
      if (typeof req.body.targetUsers === 'string') {
        req.body.targetUsers = JSON.parse(req.body.targetUsers);
      }
      
      // Parser technologies si c'est une string JSON
      if (typeof req.body.technologies === 'string') {
        req.body.technologies = JSON.parse(req.body.technologies);
      }
      
      // Parser supportTypes si c'est une string JSON
      if (req.body.supportTypes && typeof req.body.supportTypes === 'string') {
        req.body.supportTypes = JSON.parse(req.body.supportTypes);
      }
      
      // Parser contributorTypes si c'est une string JSON
      if (req.body.contributorTypes && typeof req.body.contributorTypes === 'string') {
        req.body.contributorTypes = JSON.parse(req.body.contributorTypes);
      }
      
      // Parser screenshots si c'est une string JSON
      if (req.body.screenshots && typeof req.body.screenshots === 'string') {
        req.body.screenshots = JSON.parse(req.body.screenshots);
      }
      
      next();
    } catch (error) {
      return res.status(400).json({
        success: false,
        error: 'Invalid JSON format in request body',
        code: 'INVALID_JSON_FORMAT'
      });
    }
  }),
  orDiscardUploads(validateRequest(publicGoodCreateSchema)),
  (async (req: Request, res: Response) => {
    let saved = false;
    let failure: unknown;
    try {
      const privyUserId = req.user?.sub;
      if (!privyUserId) {
        return res.status(401).json({ 
          success: false, 
          error: 'User not authenticated', 
          code: 'UNAUTHENTICATED' 
        });
      }

      // Récupérer l'utilisateur depuis la DB
      const user = await prisma.user.findUnique({ where: { privyUserId } });
      if (!user) {
        return res.status(401).json({ 
          success: false, 
          error: 'User not found', 
          code: 'USER_NOT_FOUND' 
        });
      }

      // Récupérer les URLs R2 des fichiers uploadés
      const uploadedFiles = getPublicGoodUploadedUrls(req);
      
      // Merger les URLs des fichiers uploadés avec le body
      const createData = {
        ...req.body,
        submitterId: user.id,
        ...(uploadedFiles.logo && { logo: uploadedFiles.logo }),
        ...(uploadedFiles.banner && { banner: uploadedFiles.banner }),
        ...(uploadedFiles.screenshots && { screenshots: uploadedFiles.screenshots })
      };

      logDeduplicator.info('Files uploaded to R2 successfully', uploadedFiles);

      const publicGood = await publicGoodService.create(createData);
      saved = true;
      res.status(201).json({
        success: true,
        message: 'Project submitted successfully',
        data: publicGood
      });
    } catch (error) {
      failure = error;
      logDeduplicator.error('Error creating public good:', { error: error instanceof Error ? error.message : String(error), body: req.body });
      
      if (error instanceof PublicGoodError) {
        return res.status(error.statusCode).json({
          success: false,
          error: error.message,
          code: error.code
        });
      }

      res.status(500).json({
        success: false,
        error: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR'
      });
    } finally {
      if (!saved) await discardUnsavedUploads(req, failure);
    }
  }) as RequestHandler
);

// ========== ROUTE 5: PUT /publicgoods/:id - Modifier un projet avec upload (R2) ==========
router.put('/:id',
  validatePrivyToken,
  uploadPublicGoodFilesR2,
  handlePublicGoodUploadErrorR2,
  validateAndUploadPublicGoodToR2,
  // Parser les JSON strings avant validation
  orDiscardUploads((req: Request, res: Response, next: NextFunction) => {
    try {
      // Parser targetUsers si c'est une string JSON
      if (typeof req.body.targetUsers === 'string') {
        req.body.targetUsers = JSON.parse(req.body.targetUsers);
      }
      
      // Parser technologies si c'est une string JSON
      if (typeof req.body.technologies === 'string') {
        req.body.technologies = JSON.parse(req.body.technologies);
      }
      
      // Parser supportTypes si c'est une string JSON
      if (req.body.supportTypes && typeof req.body.supportTypes === 'string') {
        req.body.supportTypes = JSON.parse(req.body.supportTypes);
      }
      
      // Parser contributorTypes si c'est une string JSON
      if (req.body.contributorTypes && typeof req.body.contributorTypes === 'string') {
        req.body.contributorTypes = JSON.parse(req.body.contributorTypes);
      }
      
      // Parser screenshots si c'est une string JSON
      if (req.body.screenshots && typeof req.body.screenshots === 'string') {
        req.body.screenshots = JSON.parse(req.body.screenshots);
      }
      
      next();
    } catch (error) {
      return res.status(400).json({
        success: false,
        error: 'Invalid JSON format in request body',
        code: 'INVALID_JSON_FORMAT'
      });
    }
  }),
  orDiscardUploads(validateRequest(publicGoodUpdateSchema)),
  (async (req: Request, res: Response) => {
    let saved = false;
    let failure: unknown;
    try {
      const id = parseInt(String(req.params.id), 10);
      if (isNaN(id)) {
        return res.status(400).json({ 
          success: false,
          error: 'Invalid ID format', 
          code: 'INVALID_ID_FORMAT' 
        });
      }

      const privyUserId = req.user?.sub;
      if (!privyUserId) {
        return res.status(401).json({ 
          success: false, 
          error: 'User not authenticated', 
          code: 'UNAUTHENTICATED' 
        });
      }

      // Récupérer l'utilisateur depuis la DB
      const user = await prisma.user.findUnique({ where: { privyUserId } });
      if (!user) {
        return res.status(401).json({ 
          success: false, 
          error: 'User not found', 
          code: 'USER_NOT_FOUND' 
        });
      }

      // Vérifier ownership (owner OU ADMIN)
      await publicGoodService.checkOwnership(id, user.id, user.role);

      // Récupérer les URLs R2 des fichiers uploadés
      const uploadedFiles = getPublicGoodUploadedUrls(req);
      
      // Merger les URLs des fichiers uploadés avec le body
      const updateData = {
        ...req.body,
        ...(uploadedFiles.logo && { logo: uploadedFiles.logo }),
        ...(uploadedFiles.banner && { banner: uploadedFiles.banner }),
        ...(uploadedFiles.screenshots && { screenshots: uploadedFiles.screenshots })
      };

      const publicGood = await publicGoodService.update(id, updateData);
      saved = true;
      res.json({
        success: true,
        message: 'Project updated successfully',
        data: publicGood
      });
    } catch (error) {
      failure = error;
      logDeduplicator.error('Error updating public good:', { error: error instanceof Error ? error.message : String(error), id: req.params.id, body: req.body });
      
      if (error instanceof PublicGoodError) {
        return res.status(error.statusCode).json({
          success: false,
          error: error.message,
          code: error.code
        });
      }

      res.status(500).json({
        success: false,
        error: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR'
      });
    } finally {
      if (!saved) await discardUnsavedUploads(req, failure);
    }
  }) as RequestHandler
);

// ========== ROUTE 6: DELETE /publicgoods/:id - Supprimer un projet ==========
router.delete('/:id', validatePrivyToken, (async (req: Request, res: Response) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) {
      return res.status(400).json({ 
        success: false,
        error: 'Invalid ID format', 
        code: 'INVALID_ID_FORMAT' 
      });
    }

    const privyUserId = req.user?.sub;
    if (!privyUserId) {
      return res.status(401).json({ 
        success: false, 
        error: 'User not authenticated', 
        code: 'UNAUTHENTICATED' 
      });
    }

    // Récupérer l'utilisateur depuis la DB
    const user = await prisma.user.findUnique({ where: { privyUserId } });
    if (!user) {
      return res.status(401).json({ 
        success: false, 
        error: 'User not found', 
        code: 'USER_NOT_FOUND' 
      });
    }

    // Vérifier ownership (owner OU ADMIN)
    await publicGoodService.checkOwnership(id, user.id, user.role);

    await publicGoodService.delete(id);
    res.json({ 
      success: true,
      message: 'Project deleted successfully' 
    });
  } catch (error) {
    logDeduplicator.error('Error deleting public good:', { error: error instanceof Error ? error.message : String(error), id: req.params.id });
    
    if (error instanceof PublicGoodError) {
      return res.status(error.statusCode).json({
        success: false,
        error: error.message,
        code: error.code
      });
    }

    res.status(500).json({
      success: false,
      error: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR'
    });
  }
}) as RequestHandler);

// ========== ROUTE 7: PATCH /publicgoods/:id/review - Review un projet (MODERATOR only) ==========
router.patch('/:id/review', 
  validatePrivyToken, 
  requireModerator,
  validateRequest(publicGoodReviewSchema),
  (async (req: Request, res: Response) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (isNaN(id)) {
        return res.status(400).json({ 
          success: false,
          error: 'Invalid ID format', 
          code: 'INVALID_ID_FORMAT' 
        });
      }

      const privyUserId = req.user?.sub;
      if (!privyUserId) {
        return res.status(401).json({ 
          success: false, 
          error: 'User not authenticated', 
          code: 'UNAUTHENTICATED' 
        });
      }

      // Récupérer l'utilisateur depuis la DB
      const user = await prisma.user.findUnique({ where: { privyUserId } });
      if (!user) {
        return res.status(401).json({ 
          success: false, 
          error: 'User not found', 
          code: 'USER_NOT_FOUND' 
        });
      }

      const { status, reviewNotes, rejectionReason } = req.body;
      const publicGood = await publicGoodService.review(id, {
        status,
        reviewerId: user.id,
        reviewNotes,
        rejectionReason
      });

      res.json({
        success: true,
        message: 'Project reviewed successfully',
        data: publicGood
      });
    } catch (error) {
      logDeduplicator.error('Error reviewing public good:', { error: error instanceof Error ? error.message : String(error), id: req.params.id, body: req.body });
      
      if (error instanceof PublicGoodError) {
        return res.status(error.statusCode).json({
          success: false,
          error: error.message,
          code: error.code
        });
      }

      res.status(500).json({
        success: false,
        error: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR'
      });
    }
  }) as RequestHandler
);

export default router;

