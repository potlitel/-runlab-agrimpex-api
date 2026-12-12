const express = require('express');
const router = express.Router();
const notifications = require('../services/notificationManager');

// GET /api/notifications — notificaciones del perfil resuelto.
router.get('/', (req, res) => {
  try {
    const items = notifications.list(req.profile);
    res.json({
      notifications: items,
      unreadCount: notifications.unreadCount(items),
      total: items.length,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/notifications/:id/read — idempotente.
router.patch('/:id/read', (req, res) => {
  try {
    const notification = notifications.markRead(req.profile, req.params.id);
    if (!notification) {
      return res.status(404).json({ error: 'Notificación no encontrada' });
    }
    res.json({ notification });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/notifications/read-all
router.post('/read-all', (req, res) => {
  try {
    res.json(notifications.markAllRead(req.profile));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
