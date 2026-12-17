// These desktop workers are owned by the mobile engine (including background sync).
import { useRef } from 'react';
export function useStartupLoad(){
  return {quickLoadDone:true,quickLoadHadAccountsRef:useRef(false),startupKeychainPhase:null};
}
export function usePipelineCoordinator(){}
export function useEmailScheduler(){}
export function useSearchIndexConfig(){}
