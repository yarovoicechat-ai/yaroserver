import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { Room } from '../models/room.model';
import { User } from '../models/user.model';

// Public invite cards deliberately expose only fields already shown on the card.
export const getPublicShare = async (req: Request, res: Response) => {
  const id = String(req.params.id || '').trim();
  if (!['room', 'user'].includes(String(req.params.kind)) || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
    return res.status(400).json({ success: false });
  }
  try {
    res.setHeader('Cache-Control', 'public, max-age=60');
    const makeAbsoluteImageUrl = (url?: string) => {
      if (!url || typeof url !== 'string') return 'https://yaroapp.in/default-avatar.webp';
      const trimmed = url.trim();
      if (/^https?:\/\//i.test(trimmed)) return trimmed;
      if (trimmed.startsWith('/')) return `https://api.yaroapp.in${trimmed}`;
      return `https://api.yaroapp.in/uploads/${trimmed}`;
    };

    if (req.params.kind === 'room') {
      const isNum = !isNaN(Number(id));
      const room = await Room.findOne({
        isBanned: { $ne: true },
        $or: [
          { channelName: id },
          ...(isNum ? [{ roomId: Number(id) }, { channelName: String(id) }] : []),
          ...(Types.ObjectId.isValid(id) ? [{ _id: id }] : []),
        ],
      }).select('title channelName coverImage ownerId isActive roomId').lean();
      if (!room) return res.status(404).json({ success: false });
      const owner = await User.findById(room.ownerId).select('name image').lean();
      const rawImage = room.coverImage || owner?.image || '';
      return res.json({
        success: true,
        data: {
          kind: 'room',
          id: room.channelName || String((room as any).roomId || id),
          name: room.title || 'Yaro Voice Room',
          image: makeAbsoluteImageUrl(rawImage),
          isActive: room.isActive,
        },
      });
    }
    if (!/^\d+$/.test(id) && !Types.ObjectId.isValid(id)) return res.status(404).json({ success: false });
    const user = await User.findOne({ isDeleted: { $ne: true }, isBlocked: { $ne: true },
      $or: [...(/^\d+$/.test(id) ? [{ userId: Number(id) }] : []),
        ...(Types.ObjectId.isValid(id) ? [{ _id: id }] : [])],
    }).select('name image userId followersCount visitorsCount').lean();
    if (!user) return res.status(404).json({ success: false });
    return res.json({
      success: true,
      data: {
        kind: 'user',
        id: String(user.userId),
        name: user.name || 'Yaro User',
        image: makeAbsoluteImageUrl(user.image),
        followers: user.followersCount || 0,
        visitors: user.visitorsCount || 0,
      },
    });
  } catch (_) {
    return res.status(503).json({ success: false });
  }
};
