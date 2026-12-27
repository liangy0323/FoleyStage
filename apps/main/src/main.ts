import { startMainApplication } from '@/bootstrap';
import { app } from 'electron';
import { ENABLE_PRODUCTION_LOGS } from '@/constants';
import { enableProductionLogs } from '@/infrastructure/logging';

enableProductionLogs(app.isPackaged, process.env.FOLEYSTAGE_DEV_ROOT, ENABLE_PRODUCTION_LOGS);
startMainApplication();
