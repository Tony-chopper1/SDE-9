import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ActionApprovalPanel } from '../components/ActionApprovalPanel';
import { buildDesktopActionSequence } from '../utils/actionProposal';

afterEach(() => {
  cleanup();
});

describe('Phase 5 ActionApprovalPanel Component', () => {
  it('renders full sequence preview details and invokes Approve, Reject, Cancel, and Emergency Stop', () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const onCancel = vi.fn();
    const onEmergencyStop = vi.fn();

    const seq = buildDesktopActionSequence({
      sequenceId: 'seq-ui-1',
      title: 'Enter fix and save in VS Code',
      intentSummary: 'Type cast helper and press Ctrl+S',
      targetWindow: {
        appName: 'Visual Studio Code',
        windowTitle: 'app.py — SDK-9',
      },
      steps: [
        {
          stepId: 'step-1',
          kind: 'type_text',
          description: 'Enter safe cast expression',
          targetLabel: 'Line 42 editor field',
          text: 'int(user_input)',
          expectedResult: 'Typed int(user_input) on line 42',
        },
        {
          stepId: 'step-2',
          kind: 'hotkey',
          description: 'Save buffer',
          targetLabel: 'VS Code editor',
          shortcut: 'Ctrl+S',
          expectedResult: 'File saved to disk',
        },
      ],
    });

    render(
      <ActionApprovalPanel
        sequence={seq}
        executionState="awaiting_approval"
        stepStatuses={{ 'step-1': 'pending', 'step-2': 'pending' }}
        isDesktopRuntime={true}
        onApprove={onApprove}
        onReject={onReject}
        onCancel={onCancel}
        onEmergencyStop={onEmergencyStop}
      />
    );

    expect(screen.getByText('Visual Studio Code — app.py — SDK-9')).toBeTruthy();
    expect(screen.getByText('Line 42 editor field')).toBeTruthy();
    expect(screen.getByText('int(user_input)')).toBeTruthy();
    expect(screen.getByText('Ctrl+S')).toBeTruthy();
    expect(screen.getByText('File saved to disk')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Approve and execute desktop action sequence' }));
    expect(onApprove).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole('button', { name: 'Reject desktop action sequence' }));
    expect(onReject).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel desktop action sequence' }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Emergency Stop all desktop actions' }));
    expect(onEmergencyStop).toHaveBeenCalledTimes(1);
  });

  it('requires explicit consequential confirmation checkbox before Approve enables for sensitive actions', () => {
    const onApprove = vi.fn();
    const seq = buildDesktopActionSequence({
      sequenceId: 'seq-ui-cons',
      title: 'Send confirmation message',
      intentSummary: 'Click Send button after typing message',
      targetWindow: {
        appName: 'Google Chrome',
        windowTitle: 'Mail Compose',
      },
      steps: [
        {
          stepId: 'step-1',
          kind: 'click',
          description: 'Click Send email button',
          targetLabel: 'Send email button',
          x: 640,
          y: 520,
          expectedResult: 'Message sent to recipient',
        },
      ],
    });

    expect(seq.requiresActionSpecificConfirm).toBe(true);

    render(
      <ActionApprovalPanel
        sequence={seq}
        executionState="awaiting_approval"
        stepStatuses={{ 'step-1': 'pending' }}
        onApprove={onApprove}
        onReject={vi.fn()}
        onCancel={vi.fn()}
        onEmergencyStop={vi.fn()}
      />
    );

    const approveBtn = screen.getByRole('button', {
      name: 'Approve and execute desktop action sequence',
    }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);

    const checkbox = screen.getByRole('checkbox', {
      name: 'Confirm consequential action execution',
    });
    fireEvent.click(checkbox);
    expect(approveBtn.disabled).toBe(false);

    fireEvent.click(approveBtn);
    expect(onApprove).toHaveBeenCalledWith(true);
  });

  it('displays candidate selection when multiple matching Notepad windows exist', () => {
    const onSelect = vi.fn();
    const onCancelSelection = vi.fn();
    const candidates = [
      {
        available: true,
        appName: 'notepad',
        processName: 'notepad',
        windowTitle: 'Untitled - Notepad',
        appType: 'document' as const,
        pid: 1111,
        hwnd: '1001',
      },
      {
        available: true,
        appName: 'notepad',
        processName: 'notepad',
        windowTitle: 'meeting-notes.txt - Notepad',
        appType: 'document' as const,
        pid: 1112,
        hwnd: '1002',
      },
    ];

    render(
      <ActionApprovalPanel
        sequence={null}
        targetCandidates={candidates}
        requestedAppName="Notepad"
        executionState="idle"
        stepStatuses={{}}
        onSelectTargetWindow={onSelect}
        onCancelSelection={onCancelSelection}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onCancel={vi.fn()}
        onEmergencyStop={vi.fn()}
      />
    );

    expect(screen.getByText('Select target window for Notepad')).toBeTruthy();
    expect(screen.getByText('Untitled - Notepad')).toBeTruthy();
    expect(screen.getByText('meeting-notes.txt - Notepad')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Select window meeting-notes.txt - Notepad' }));
    expect(onSelect).toHaveBeenCalledWith(candidates[1]);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel target window selection' }));
    expect(onCancelSelection).toHaveBeenCalledTimes(1);
  });
});
