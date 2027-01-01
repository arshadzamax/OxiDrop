import { Share } from 'react-native';

export { decodeBase64, encodeBase64, sanitizeFileName, formatBytes } from '@oxidrop/core';

export const copyRoomCode = (code) => {
  Share.share({
    message: code,
    title: 'OxiDrop Room Code',
  });
};

export const copyToClipboard = (text) => {
  Share.share({
    message: text,
  });
};
