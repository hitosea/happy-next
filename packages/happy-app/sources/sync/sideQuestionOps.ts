import {
    SIDE_QUESTION_ASK_RPC,
    SIDE_QUESTION_CANCEL_RPC,
    SIDE_QUESTION_CLOSE_RPC,
    SIDE_QUESTION_POLL_RPC,
    type SideQuestionAskRequest,
    type SideQuestionAskResponse,
    type SideQuestionCancelRequest,
    type SideQuestionCancelResponse,
    type SideQuestionCloseRequest,
    type SideQuestionCloseResponse,
    type SideQuestionPollRequest,
} from 'happy-wire';
import { apiSocket } from './apiSocket';

export async function sessionSideQuestionAsk(
    sessionId: string,
    request: SideQuestionAskRequest,
): Promise<SideQuestionAskResponse> {
    return apiSocket.sessionRPC<SideQuestionAskResponse, SideQuestionAskRequest>(
        sessionId,
        SIDE_QUESTION_ASK_RPC,
        request,
        30000,
    );
}

export async function sessionSideQuestionPoll(
    sessionId: string,
    request: SideQuestionPollRequest,
): Promise<SideQuestionAskResponse> {
    return apiSocket.sessionRPC<SideQuestionAskResponse, SideQuestionPollRequest>(
        sessionId,
        SIDE_QUESTION_POLL_RPC,
        request,
        30000,
    );
}

export async function sessionSideQuestionCancel(
    sessionId: string,
    request: SideQuestionCancelRequest = {},
): Promise<SideQuestionCancelResponse> {
    return apiSocket.sessionRPC<SideQuestionCancelResponse, SideQuestionCancelRequest>(
        sessionId,
        SIDE_QUESTION_CANCEL_RPC,
        request,
        10000,
    );
}

export async function sessionSideQuestionClose(
    sessionId: string,
    request: SideQuestionCloseRequest = {},
): Promise<SideQuestionCloseResponse> {
    return apiSocket.sessionRPC<SideQuestionCloseResponse, SideQuestionCloseRequest>(
        sessionId,
        SIDE_QUESTION_CLOSE_RPC,
        request ?? {},
        10000,
    );
}
