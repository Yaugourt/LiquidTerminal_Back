import path from 'path';
import { logDeduplicator } from '../utils/logDeduplicator';
import fs from 'fs';

// Fonction pour nettoyer les anciens fichiers
export const cleanupOldFiles = async (maxAge: number = 24 * 60 * 60 * 1000) => {
  try {
    const uploadDir = 'uploads/logos/';
    if (!fs.existsSync(uploadDir)) return;

    const files = fs.readdirSync(uploadDir);
    const now = Date.now();

    for (const file of files) {
      const filePath = path.join(uploadDir, file);
      const stats = fs.statSync(filePath);
      
      if (now - stats.mtime.getTime() > maxAge) {
        fs.unlinkSync(filePath);
        logDeduplicator.info('Cleaned up old file', { filename: file });
      }
    }
  } catch (error) {
    logDeduplicator.error('Error cleaning up old files', { error: error instanceof Error ? error.message : String(error) });
  }
};
