//app.ts

import express from 'express';
import { errorHandler } from './middlewares/errorHandler';
import cors from 'cors';
import routes from './routes'; // Importa el enrutador que tienes en la carpeta routes
import { smartCacheMiddleware, startCacheWatcher } from "./middlewares/smartCache";

const app = express();
app.set('etag', false);

// Configuración de middlewares
app.use(
  cors({
    origin: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);
app.use(express.json());

app.use(smartCacheMiddleware);
startCacheWatcher();

// Ruta base para verificar que el servidor está vivo
app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'Servidor DWH funcionando correctamente' });
});

// Conectar todas tus rutas modulares bajo el prefijo /api
app.use('/api', routes);

app.use(errorHandler);

export default app;