// 摆件与手摆检查共用。法向 i、切向 j；正方向指向组外。
export const end = (r,i,sign) => sign*r[['x','y'][i]+(sign>0 ? '2' : '1')];
export function edges(s,root,at) {
  // 与原 escapeLanes 相同：比较焊盘到四条本体边的有符号距离。等距优先板内空间大的一侧。
  return [0,1].flatMap(i => [-1,1].map(sign => {
    const dist = end(root.body,i,sign)-sign*at[i];
    const room = (sign>0 ? [s.board.width,s.board.height][i] : 0)-end(root.bbox,i,sign);
    return {i,j:1-i,sign,dist,room,name:(i ? sign>0?'上':'下' : sign>0?'右':'左')};
  })).sort((a,b) => Math.abs(a.dist-b.dist) > .01 ? a.dist-b.dist : b.room-a.room);
}
