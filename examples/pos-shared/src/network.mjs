// The demo's "internet down" switch: wraps a CBMS client so that, while switched off, every send
// fails the way an unplugged cable does. Bills then stay PENDING and drain when it is back on.

import { TransientError } from '@cbms-local/cbms';

export function switchableClient(real, network) {
  const off = async () => ({
    ok: false,
    error: new TransientError('network', 'Could not reach CBMS: network switched off in the demo'),
  });
  return {
    baseUrl: real.baseUrl,
    sendBill: (body) => (network.online ? real.sendBill(body) : off()),
    sendReturn: (body) => (network.online ? real.sendReturn(body) : off()),
  };
}
