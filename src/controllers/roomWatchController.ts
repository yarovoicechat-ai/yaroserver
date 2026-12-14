import { Response } from 'express';
import { AuthRequest } from '../middlewares/authorize.middleware';
import sendResponse from '../utils/reponse';
import {
  searchYouTube,
  getWatchSession,
  selectVideo,
  updatePlayback,
  closeWatchSession,
  addToQueue,
  removeFromQueue,
  RoomWatchError,
} from '../services/roomWatch.service';

const handle = (work: (req: AuthRequest) => Promise<any>) => async (req: AuthRequest, res: Response) => {
  try {
    return sendResponse(res, 200, true, 'Watch session updated', await work(req));
  } catch (error: any) {
    const status = error instanceof RoomWatchError ? error.status : 500;
    return sendResponse(res, status, false, error.message || 'Watch Together operation failed');
  }
};

import mongoose from 'mongoose';
import { User } from '../models/user.model';

export const searchYouTubeController = handle(async req => {
  const authUserId = String(req.user?.id || (req.user as any)?._id || '').trim();
  const numericUserId = req.user?.userId ? String(req.user.userId).trim() : '';

  // If user info is attached, verify account is not blocked
  if (authUserId || numericUserId) {
    const userLookup: any[] = [];
    if (authUserId && mongoose.Types.ObjectId.isValid(authUserId)) userLookup.push({ _id: authUserId });
    if (numericUserId) userLookup.push({ userId: numericUserId });

    const userDoc = userLookup.length > 0 ? await User.findOne({ $or: userLookup }).select('hasVideoAccess canWatchTogether isBlocked isDeleted').lean() : null;
    if (userDoc && (userDoc.isBlocked || userDoc.isDeleted)) {
      throw new RoomWatchError('Account is restricted', 403);
    }
  }

  const q = String(req.query?.q || '');
  const pageToken = String(req.query?.pageToken || '');
  return searchYouTube(q, pageToken);
});

export const getWatchSessionController = handle(async req => {
  const roomId = String(req.params.id || '');
  return getWatchSession(roomId);
});

export const selectVideoController = handle(async req => {
  const roomId = String(req.params.id || '');
  return selectVideo(roomId, req.body, req.user);
});

export const updatePlaybackController = handle(async req => {
  const roomId = String(req.params.id || '');
  return updatePlayback(roomId, req.body, req.user);
});

export const closeWatchSessionController = handle(async req => {
  const roomId = String(req.params.id || '');
  return closeWatchSession(roomId, req.user);
});

export const addToQueueController = handle(async req => {
  const roomId = String(req.params.id || '');
  return addToQueue(roomId, req.body, req.user);
});

export const removeFromQueueController = handle(async req => {
  const roomId = String(req.params.id || '');
  const videoId = String(req.params.videoId || '');
  return removeFromQueue(roomId, videoId, req.user);
});

/**
 * GET /api/youtube/embed-player
 * Serves a clean HTTPS wrapper page with explicit Origin + Referrer-Policy headers
 * so YouTube IFrame API plays smoothly inside Android WebView without Error 153.
 */
export const renderYouTubeEmbedPlayer = (req: AuthRequest, res: Response) => {
  const rawVideoId = String(req.query?.videoId || '').trim();
  const safeVideoId = /^[\w-]{6,20}$/.test(rawVideoId) ? rawVideoId : '';
  const startSec = Math.max(0, Math.floor(Number(req.query?.start || 0) || 0));
  const autoplay = String(req.query?.autoplay ?? '1') === '0' ? 0 : 1;
  const hostOrigin = `${req.protocol || 'https'}://${req.get('host') || 'api.yaroapp.in'}`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cache-Control', 'no-store');

  return res.status(200).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="referrer" content="strict-origin-when-cross-origin" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; background: #000; }
    html, body, #player { width: 100%; height: 100%; overflow: hidden; background: #000; }
  </style>
</head>
<body>
  <div id="player"></div>
  <script>
    var videoId = ${JSON.stringify(safeVideoId)};
    var startSec = ${startSec};
    var autoplayFlag = ${autoplay};
    var embedOrigin = ${JSON.stringify(hostOrigin)};
    var player = null;
    function postToApp(obj) {
      try {
        if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
          window.ReactNativeWebView.postMessage(JSON.stringify(obj));
        }
      } catch (e) {}
    }
    var tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.onerror = function() { postToApp({ event: 'onError', code: 5 }); };
    var first = document.getElementsByTagName('script')[0];
    first.parentNode.insertBefore(tag, first);

    window.__yaroStopAllMedia = function() {
      try {
        if (player) {
          if (player.mute) player.mute();
          if (player.pauseVideo) player.pauseVideo();
          if (player.stopVideo) player.stopVideo();
          if (player.destroy) player.destroy();
          player = null;
        }
        var els = document.querySelectorAll('video, audio');
        for (var i = 0; i < els.length; i++) {
          try { els[i].muted = true; els[i].pause(); } catch (e) {}
        }
      } catch (e) {}
    };

    function onYouTubeIframeAPIReady() {
      if (window.__yaroPlayerCreated) return;
      window.__yaroPlayerCreated = true;
      if (!videoId) {
        postToApp({ event: 'onError', code: 2 });
        return;
      }
      try {
        player = new YT.Player('player', {
          width: '100%',
          height: '100%',
          videoId: videoId,
          playerVars: {
            autoplay: autoplayFlag,
            controls: 0,
            fs: 0,
            disablekb: 1,
            rel: 0,
            playsinline: 1,
            enablejsapi: 1,
            modestbranding: 1,
            iv_load_policy: 3,
            start: startSec,
            origin: embedOrigin,
            widget_referrer: embedOrigin
          },
          events: {
            onReady: function(event) {
              postToApp({ event: 'onReady', duration: player.getDuration ? player.getDuration() : 0 });
              try {
                if (startSec > 0 && player.seekTo) player.seekTo(startSec, true);
                if (autoplayFlag === 1 && player.playVideo) player.playVideo();
              } catch (e) {}
            },
            onStateChange: function(event) {
              var currentVid = '';
              try {
                var u = player.getVideoUrl ? player.getVideoUrl() : '';
                var m = u && u.match(/v=([\\w-]{11})/);
                if (m && m[1]) currentVid = m[1];
              } catch (e) {}
              postToApp({
                event: 'onStateChange',
                data: event.data,
                currentTime: player && player.getCurrentTime ? player.getCurrentTime() : 0,
                videoId: currentVid
              });
            },
            onError: function(event) {
              postToApp({ event: 'onError', code: event.data });
            }
          }
        });
      } catch (err) {
        postToApp({ event: 'onError', code: 5 });
      }
    }

    setInterval(function() {
      if (player && player.getCurrentTime) {
        try {
          postToApp({
            event: 'onCurrentTime',
            currentTime: player.getCurrentTime(),
            duration: player.getDuration ? player.getDuration() : 0
          });
        } catch (e) {}
      }
    }, 1000);
  </script>
</body>
</html>`);
};
