import { Section, Text } from '@react-email/components';
import * as React from 'react';
import { content, paragraph } from '../css/styles';
import { EmailButton, MailBody } from '../partials/partials';

interface Props {
  inviteLink: string;
}

export const InvitationEmail = ({ inviteLink }: Props) => {
  return (
    <MailBody>
      <Section style={content}>
        <Text style={paragraph}>Hi there,</Text>
        <Text style={paragraph}>
          You have been invited to Docmost.
        </Text>
        <Text style={paragraph}>
          Accept the invitation below to join the document workspace.
        </Text>
      </Section>
      <EmailButton href={inviteLink}>Join Docmost</EmailButton>
    </MailBody>
  );
};

export default InvitationEmail;
