import { useMemo } from 'react';

// The sender-grouped list (grouping by sender): its tree flattened into the rows the sender
// virtualizer draws, and where in that tree the open message sits. `selKey` reads the store
// imperatively; it is not a dependency of either memo.
export function useSenderFlatItems({ senderGroups, emailListGrouping, expandedSender, expandedTopics, expandedEmail, layoutMode, selectedEmailId, selKey }) {
  // Flatten sender-grouped hierarchy into a virtual list
  const senderFlatItems = useMemo(() => {
    if (emailListGrouping !== 'sender' || !senderGroups || senderGroups.length === 0) return [];
    const items = [];
    for (const sender of senderGroups) {
      items.push({ type: 'sender', sender });
      if (expandedSender === sender.senderEmail) {
        for (const topic of sender.topics) {
          const topicKey = `${sender.senderEmail}-${topic.topicId}`;
          items.push({ type: 'topic', topic, sender, topicKey });
          if (expandedTopics.has(topicKey)) {
            for (const email of topic.emails) {
              items.push({ type: 'sender-email', email, sender, topic });
              if (expandedEmail === selKey(email) && layoutMode !== 'three-column') {
                items.push({ type: 'email-body', email });
              }
            }
          }
        }
      }
    }
    return items;
  }, [senderGroups, emailListGrouping, expandedSender, expandedTopics, expandedEmail, layoutMode]);

  // Which sender / topic holds the open message, so the collapsed tree can
  // still say where you are. Null outside sender grouping.
  const selectedSenderLocus = useMemo(() => {
    if (emailListGrouping !== 'sender' || !senderGroups || selectedEmailId == null) return null;
    for (const sender of senderGroups) {
      for (const topic of sender.topics) {
        if (topic.emails.some(e => selectedEmailId === selKey(e))) {
          return { senderEmail: sender.senderEmail, topicKey: `${sender.senderEmail}-${topic.topicId}` };
        }
      }
    }
    return null;
  }, [senderGroups, emailListGrouping, selectedEmailId]);

  return { senderFlatItems, selectedSenderLocus };
}
