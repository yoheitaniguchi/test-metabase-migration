// 書き込みの作業の状態を、各画面から知らせる（実行中・読み込み中など。session.ts の Work）

import { createContext, useContext, type Dispatch, type SetStateAction } from 'react';
import { idleWork, type Work } from './session';

export const WorkContext = createContext<{ work: Work; setWork: Dispatch<SetStateAction<Work>> }>({ work: idleWork, setWork: () => {} });
export const useWork = () => useContext(WorkContext);
