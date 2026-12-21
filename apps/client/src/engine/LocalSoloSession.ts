import type { ClientMessage, ServerMessage } from '@zoomers/shared';
import { RoomManager, type SocketLike } from '@zoomers/shared/room-manager';

/** Runs the same room and round lifecycle in the browser without a network connection. */
export class LocalSoloSession {
  private readonly roomManager = new RoomManager();
  private readonly socket: SocketLike;
  private disposed = false;

  constructor(onMessage: (message: ServerMessage) => void) {
    this.socket = {
      readyState: 1,
      send: (data) => {
        if (!this.disposed) onMessage(JSON.parse(data) as ServerMessage);
      },
    };
  }

  start(playerName: string): void {
    if (this.disposed) return;
    this.roomManager.startSolo(this.socket, playerName);
  }

  send(message: ClientMessage): void {
    if (this.disposed) return;
    switch (message.type) {
      case 'player_input':
        this.roomManager.handlePlayerInput(
          this.socket,
          message.targetYaw,
          message.boostPressed,
          message.seq,
        );
        break;
      case 'set_paused':
        this.roomManager.setPaused(this.socket, message.paused);
        break;
      case 'leave_room':
        this.roomManager.leaveRoom(this.socket);
        this.dispose();
        break;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.roomManager.leaveCurrentRoom(this.socket);
  }
}
